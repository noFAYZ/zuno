/*!
 * Opus playback: Symphonia reads the container and libopus decodes the audio.
 *
 * Symphonia does not include an Opus decoder. YouTube often provides Opus in WebM, sometimes
 * as the only available audio format. Symphonia reads WebM and Ogg containers; libopus decodes
 * their Opus packets.
 *
 * Other formats use `rodio::Decoder`. This module handles Opus only.
 */

use std::collections::VecDeque;
use std::time::Duration;

use rodio::{ChannelCount, SampleRate, Source};
use symphonia::core::codecs::audio::well_known::CODEC_ID_OPUS;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::units::{Duration as SymphoniaDuration, Time, TimeBase};

/// Opus always decodes at 48 kHz, whatever the source was encoded from. Fixed by RFC 6716.
const OPUS_SAMPLE_RATE: u32 = 48_000;

/// Longest Opus frame is 120 ms, which at 48 kHz is 5760 samples per channel.
const MAX_FRAME_SAMPLES: usize = 5_760;

/// Whether a mime type names something only libopus can decode.
pub(crate) fn is_opus(mime_type: &str) -> bool {
    let lowered = mime_type.to_ascii_lowercase();
    // YouTube's WebM audio uses Opus, even when the MIME type omits the codec name.
    lowered.contains("opus") || lowered.contains("webm")
}

/**
 * Detects a stored file's container from its first bytes.
 *
 * Stored files may have a different MIME type from the one used for streaming. Detecting the
 * container here lets Opus files use the correct decoder. The reader is rewound before return.
 * Returns `None` when the bytes do not match a known container.
 */
pub(crate) fn sniff_container_mime(
    reader: &mut (impl std::io::Read + std::io::Seek),
) -> std::io::Result<Option<&'static str>> {
    let mut header = [0u8; 64];
    let mut filled = 0;
    while filled < header.len() {
        match reader.read(&mut header[filled..]) {
            Ok(0) => break,
            Ok(read) => filled += read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    reader.seek(std::io::SeekFrom::Start(0))?;
    Ok(container_mime_of(&header[..filled]))
}

/// The magic-number half of `sniff_container_mime`, split out so it can be tested on bytes.
fn container_mime_of(header: &[u8]) -> Option<&'static str> {
    if header.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        // Matroska. YouTube's WebM audio is always Opus, and a WebM carrying Vorbis instead is
        // rare enough that failing loudly on it beats guessing the other way on every download.
        return Some("audio/webm; codecs=\"opus\"");
    }
    if header.starts_with(b"OggS") {
        // Ogg carries either, and only the codec header inside the first page says which.
        return Some(if header.windows(8).any(|window| window == b"OpusHead") {
            "audio/opus"
        } else {
            "audio/ogg"
        });
    }
    if header.len() >= 12 && &header[4..8] == b"ftyp" {
        return Some("audio/mp4");
    }
    if header.starts_with(b"fLaC") {
        return Some("audio/flac");
    }
    None
}

/**
 * Gets the track duration from the container metadata.
 *
 * Container durations use different units, so convert them with the container's time base.
 * Returns `None` if the metadata is missing or invalid; the caller can then use the provider's
 * duration.
 */
fn container_duration(
    time_base: Option<TimeBase>,
    duration: Option<SymphoniaDuration>,
) -> Option<Duration> {
    let time = time_base?.calc_duration(duration?)?;
    let secs = time.as_secs_f64();
    (secs.is_finite() && secs >= 0.0).then(|| Duration::from_secs_f64(secs))
}

fn trim_to_samples(
    time_base: Option<TimeBase>,
    trim: SymphoniaDuration,
    channels: usize,
) -> usize {
    if trim.get() == 0 {
        return 0;
    }
    let Some(time) = time_base.and_then(|tb| tb.calc_duration(trim)) else {
        return 0;
    };
    let frames = (time.as_secs_f64() * OPUS_SAMPLE_RATE as f64).round();
    if frames.is_finite() && frames > 0.0 {
        frames as usize * channels
    } else {
        0
    }
}

pub(crate) struct OpusSource {
    format: Box<dyn FormatReader>,
    decoder: opus::Decoder,
    track_id: u32,
    time_base: Option<TimeBase>,
    channels: ChannelCount,
    /// Decoded samples not yet handed to rodio, interleaved.
    pending: VecDeque<f32>,
    /// Reused across packets so decoding does not allocate per frame.
    scratch: Vec<f32>,
    total_duration: Option<Duration>,
    /// Initial samples to skip, saved so seeking to the start skips them again.
    initial_skip_samples: usize,
    /// Samples to skip at the current position because they are encoder warm-up.
    skip_samples: usize,
    exhausted: bool,
}

impl OpusSource {
    /// Opens an Opus stream. Fails if the container has no Opus track.
    pub(crate) fn new(
        source: Box<dyn MediaSource>,
        mime_type: &str,
    ) -> Result<Self, String> {
        let stream = MediaSourceStream::new(source, Default::default());

        let mut hint = Hint::new();
        // Helps the probe pick a reader without sniffing the whole header. Harmless when wrong:
        // the probe falls back to content detection.
        if mime_type.contains("webm") || mime_type.contains("matroska") {
            hint.with_extension("webm");
        } else if mime_type.contains("ogg") || mime_type.contains("opus") {
            hint.with_extension("ogg");
        }

        let format = symphonia::default::get_probe()
            .probe(
                &hint,
                stream,
                FormatOptions::default(),
                MetadataOptions::default(),
            )
            .map_err(|error| format!("opus container probe failed: {error}"))?;

        let (track_id, time_base, channel_count, total_duration, delay) = {
            let track = format
                .tracks()
                .iter()
                .find(|track| {
                    track
                        .codec_params
                        .as_ref()
                        .and_then(|params| params.audio())
                        .is_some_and(|audio| audio.codec == CODEC_ID_OPUS)
                })
                .ok_or_else(|| "container holds no Opus track".to_string())?;

            let params = track
                .codec_params
                .as_ref()
                .and_then(|params| params.audio())
                .expect("matched audio codec above");
            let channel_count = params
                .channels
                .as_ref()
                .map(|channels| channels.count())
                .unwrap_or(2)
                .max(1);
            let total_duration = container_duration(track.time_base, track.duration).or_else(|| {
                let media_info = format.media_info();
                container_duration(media_info.time_base, media_info.duration)
            });
            (track.id, track.time_base, channel_count, total_duration, track.delay)
        };
        let channels = ChannelCount::new(channel_count as u16)
            .ok_or_else(|| "opus track declared zero channels".to_string())?;

        let opus_channels = match channel_count {
            1 => opus::Channels::Mono,
            2 => opus::Channels::Stereo,
            /*
             * libopus decodes only mono and stereo through this API; surround needs the
             * multistream decoder. YouTube Music does not serve surround, so this reports
             * rather than pretending.
             */
            other => return Err(format!("unsupported opus channel count: {other}")),
        };
        let decoder = opus::Decoder::new(OPUS_SAMPLE_RATE, opus_channels)
            .map_err(|error| format!("opus decoder init failed: {error}"))?;

        /*
         * Pre-skip. Every Opus stream begins with encoder warm-up that is not part of the
         * recording; OpusHead states how much, and playing it back is an audible tick at the
         * start of every single track.
         */
        let skip_samples = delay.unwrap_or(0) as usize * channel_count;

        Ok(Self {
            format,
            decoder,
            track_id,
            time_base,
            channels,
            pending: VecDeque::with_capacity(MAX_FRAME_SAMPLES * channel_count),
            scratch: vec![0.0; MAX_FRAME_SAMPLES * channel_count],
            total_duration,
            initial_skip_samples: skip_samples,
            skip_samples,
            exhausted: false,
        })
    }

    /// Decodes the next packet belonging to our track. False means the stream ended.
    fn fill(&mut self) -> bool {
        while !self.exhausted {
            let packet = match self.format.next_packet() {
                Ok(Some(packet)) => packet,
                Ok(None) => {
                    self.exhausted = true;
                    return false;
                }
                Err(SymphoniaError::IoError(error))
                    if error.kind() == std::io::ErrorKind::UnexpectedEof =>
                {
                    self.exhausted = true;
                    return false;
                }
                // The download may still be active. Retry timeouts instead of ending playback.
                Err(SymphoniaError::IoError(error))
                    if error.kind() == std::io::ErrorKind::TimedOut =>
                {
                    continue;
                }
                Err(error) => {
                    eprintln!("[internal][tauri][warn] opus demux ended: {error}");
                    self.exhausted = true;
                    return false;
                }
            };
            // A WebM file interleaves streams; packets for the video track are not ours.
            if packet.track_id != self.track_id {
                continue;
            }

            let frames = match self.decoder.decode_float(&packet.data, &mut self.scratch, false) {
                Ok(frames) => frames,
                Err(error) => {
                    // Skip a bad packet and keep decoding the rest of the track.
                    eprintln!("[internal][tauri][warn] opus packet dropped: {error}");
                    continue;
                }
            };

            let channels = self.channels.get() as usize;
            let sample_count = frames * channels;
            let mut decoded = &self.scratch[..sample_count.min(self.scratch.len())];
            if self.skip_samples > 0 {
                let skipped = self.skip_samples.min(decoded.len());
                self.skip_samples -= skipped;
                decoded = &decoded[skipped..];
            } else if packet.trim_start.get() > 0 {
                let trimmed = trim_to_samples(self.time_base, packet.trim_start, channels)
                    .min(decoded.len());
                decoded = &decoded[trimmed..];
            }
            if packet.trim_end.get() > 0 {
                let trim_end = trim_to_samples(self.time_base, packet.trim_end, channels);
                let keep = decoded.len().saturating_sub(trim_end);
                decoded = &decoded[..keep];
            }
            if decoded.is_empty() {
                continue;
            }
            self.pending.extend(decoded.iter().copied());
            return true;
        }
        false
    }
}

impl Iterator for OpusSource {
    type Item = f32;

    #[inline]
    fn next(&mut self) -> Option<f32> {
        if let Some(sample) = self.pending.pop_front() {
            return Some(sample);
        }
        if !self.fill() {
            return None;
        }
        self.pending.pop_front()
    }
}

impl Source for OpusSource {
    #[inline]
    fn current_span_len(&self) -> Option<usize> {
        // Channel count and sample rate never change mid-stream for Opus, so there is only ever
        // one span and its end is the end of the track.
        None
    }

    #[inline]
    fn channels(&self) -> ChannelCount {
        self.channels
    }

    #[inline]
    fn sample_rate(&self) -> SampleRate {
        SampleRate::new(OPUS_SAMPLE_RATE).expect("48 kHz is not zero")
    }

    #[inline]
    fn total_duration(&self) -> Option<Duration> {
        self.total_duration
    }

    fn try_seek(&mut self, position: Duration) -> Result<(), rodio::source::SeekError> {
        if self
            .total_duration
            .is_some_and(|total| !position.is_zero() && position >= total)
        {
            // Seeking to or past the declared end saturates at EOF so playback ends cleanly
            // instead of replaying the final page or failing on container rounding.
            self.pending.clear();
            self.exhausted = true;
            self.skip_samples = 0;
            let _ = self.decoder.reset_state();
            return Ok(());
        }

        let time = Time::try_from_secs_f64(position.as_secs_f64()).ok_or(
            rodio::source::SeekError::NotSupported { underlying_source: "OpusSource" },
        )?;
        self.format
            .seek(
                SeekMode::Coarse,
                SeekTo::Time {
                    time,
                    track_id: Some(self.track_id),
                },
            )
            .map_err(|error| {
                eprintln!("[internal][tauri][warn] opus seek failed: {error}");
                rodio::source::SeekError::NotSupported {
                    underlying_source: "OpusSource",
                }
            })?;

        // Discard buffered audio and reset decoder history so playback resumes cleanly.
        self.pending.clear();
        self.exhausted = false;
        self.skip_samples = if position.is_zero() {
            self.initial_skip_samples
        } else {
            0
        };
        let _ = self.decoder.reset_state();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        container_duration, container_mime_of, is_opus, sniff_container_mime, trim_to_samples,
    };
    use symphonia::core::units::{Duration as SymphoniaDuration, TimeBase};

    /// Byte literals spelled as numbers: the headers here are magic numbers, and writing them
    /// as escaped strings makes them harder to check against a hex dump, not easier.
    fn ogg_page(codec_header: &[u8]) -> Vec<u8> {
        let mut page = b"OggS".to_vec();
        page.extend_from_slice(&[0x00, 0x02, 0, 0, 0, 0, 0, 0]);
        page.extend_from_slice(codec_header);
        page
    }

    /**
     * A stored body is routed by its own bytes, not by what something said it was.
     *
     * The case that found this: a downloaded track whose file began 1A 45 DF A3 — Matroska
     * holding Opus — was declared `audio/mp4`, because `Track.mimeType` describes what was
     * resolved for *streaming* and a row from a playlist listing carries none at all. rodio
     * parsed the container happily and then had no Opus decoder for what was inside, so a
     * download that was perfectly intact reported "the format of the data has not been
     * recognized".
     */
    #[test]
    fn a_stored_container_is_identified_by_its_own_bytes() {
        let matroska = [0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81];
        let sniffed = container_mime_of(&matroska).expect("matroska");
        assert!(is_opus(sniffed), "WebM has to reach libopus whatever it was declared as");

        // Ogg carries either codec; only the header inside the first page distinguishes them.
        assert!(is_opus(
            container_mime_of(&ogg_page(b"OpusHead")).expect("ogg opus")
        ));
        assert!(
            !is_opus(container_mime_of(&ogg_page(&[0x01, b'v', b'o', b'r', b'b', b'i', b's']))
                .expect("ogg vorbis")),
            "rodio has a Vorbis decoder; libopus does not",
        );

        // The same mistake in reverse would send AAC to libopus, which cannot read it either.
        let mut mp4 = vec![0, 0, 0, 0x20];
        mp4.extend_from_slice(b"ftypM4A ");
        assert!(!is_opus(container_mime_of(&mp4).expect("mp4")));

        assert_eq!(container_mime_of(b"fLaC____"), Some("audio/flac"));
        // Nothing recognised leaves the declared type standing rather than inventing one.
        assert_eq!(container_mime_of(b"not a container at all"), None);
        assert_eq!(container_mime_of(&[]), None);
    }

    /// Sniffing must leave the reader at the start, or the decoder gets a headless stream.
    #[test]
    fn sniffing_rewinds_the_reader() {
        let mut body = vec![0x1A, 0x45, 0xDF, 0xA3];
        body.extend(std::iter::repeat_n(0xAB, 200));
        let mut cursor = std::io::Cursor::new(body);

        let sniffed = sniff_container_mime(&mut cursor).expect("sniff");
        assert!(is_opus(sniffed.expect("matroska")));
        assert_eq!(cursor.position(), 0, "the decoder must see the container header");

        // Shorter than the sniff window: a short read is not a failure.
        let mut tiny = std::io::Cursor::new(vec![0x1A, 0x45, 0xDF, 0xA3]);
        assert!(sniff_container_mime(&mut tiny).expect("sniff").is_some());
    }

    /**
     * A duration read through the container's time base, not by dividing by the sample rate.
     *
     * The numbers are the real ones from the failure: a track that reported 4.251 s was
     * 204,061 ms of Matroska. With crossfade at 9 s that put `remaining` inside the fade window
     * from the first tick, so every track handed straight over to the next and the queue burned
     * through fifteen songs in twenty seconds.
     */
    #[test]
    fn duration_is_read_through_the_containers_time_base() {
        // Matroska's default timecode scale: milliseconds.
        let mkv = container_duration(
            TimeBase::try_new(1, 1_000),
            Some(SymphoniaDuration::new(204_061)),
        )
        .expect("mkv duration");
        assert!(
            (mkv.as_secs_f64() - 204.061).abs() < 0.01,
            "3:24 of Matroska, not the 4.25 s that dividing by 48000 produced: {mkv:?}",
        );

        // Ogg keeps time in samples, where dividing by the rate happens to be right — the point
        // is that one formula covers both because it asks the container.
        let ogg = container_duration(
            TimeBase::try_new(1, 48_000),
            Some(SymphoniaDuration::new(9_794_928)),
        )
        .expect("ogg duration");
        assert!(
            (ogg.as_secs_f64() - 204.06).abs() < 0.01,
            "the same track in Ogg is the same length: {ogg:?}",
        );

        // Unknown stays unknown rather than becoming zero, so the caller can fall back to the
        // duration the provider reported instead of trusting a made-up one.
        assert!(container_duration(None, Some(SymphoniaDuration::new(204_061))).is_none());
        assert!(container_duration(TimeBase::try_new(1, 1_000), None).is_none());
        assert!(
            TimeBase::try_new(0, 0).is_none(),
            "a zero time base is rejected instead of panicking later",
        );
    }

    #[test]
    fn gapless_trim_converts_time_base_units_to_interleaved_opus_samples() {
        let ogg_tb = TimeBase::try_new(1, 48_000);
        assert_eq!(trim_to_samples(ogg_tb, SymphoniaDuration::ZERO, 2), 0);
        assert_eq!(trim_to_samples(ogg_tb, SymphoniaDuration::new(312), 2), 624);

        let mkv_tb = TimeBase::try_new(1, 1_000);
        assert_eq!(trim_to_samples(mkv_tb, SymphoniaDuration::new(10), 2), 960);
        assert_eq!(trim_to_samples(None, SymphoniaDuration::new(312), 2), 0);
    }

    fn ogg_crc32(bytes: &[u8]) -> u32 {
        let mut crc: u32 = 0;
        for &byte in bytes {
            crc ^= (byte as u32) << 24;
            for _ in 0..8 {
                if (crc & 0x8000_0000) != 0 {
                    crc = (crc << 1) ^ 0x04c1_1db7;
                } else {
                    crc <<= 1;
                }
            }
        }
        crc
    }

    fn build_ogg_page(header_type: u8, granule_pos: u64, seq: u32, payload: &[u8]) -> Vec<u8> {
        let mut page = Vec::with_capacity(28 + payload.len());
        page.extend_from_slice(b"OggS");
        page.push(0); // stream_structure_version
        page.push(header_type);
        page.extend_from_slice(&granule_pos.to_le_bytes());
        page.extend_from_slice(&1_u32.to_le_bytes()); // serial
        page.extend_from_slice(&seq.to_le_bytes());
        page.extend_from_slice(&0_u32.to_le_bytes()); // CRC placeholder
        page.push(1); // page_segments
        page.push(payload.len() as u8);
        page.extend_from_slice(payload);
        let crc = ogg_crc32(&page);
        page[22..26].copy_from_slice(&crc.to_le_bytes());
        page
    }

    #[test]
    fn seeking_at_or_past_duration_saturates_to_eof() {
        use rodio::Source;
        use std::time::Duration;

        let mut opus_head = Vec::with_capacity(19);
        opus_head.extend_from_slice(b"OpusHead");
        opus_head.push(1); // version
        opus_head.push(2); // channels
        opus_head.extend_from_slice(&0_u16.to_le_bytes()); // pre_skip
        opus_head.extend_from_slice(&48_000_u32.to_le_bytes()); // input sample rate
        opus_head.extend_from_slice(&0_i16.to_le_bytes()); // output gain
        opus_head.push(0); // channel mapping family

        let mut opus_tags = Vec::with_capacity(16);
        opus_tags.extend_from_slice(b"OpusTags");
        opus_tags.extend_from_slice(&0_u32.to_le_bytes());
        opus_tags.extend_from_slice(&0_u32.to_le_bytes());

        // Single 20 ms stereo Opus packet (960 samples at 48 kHz).
        let opus_packet = [0xFC, 0xFF, 0xFE];
        let mut ogg = Vec::new();
        ogg.extend_from_slice(&build_ogg_page(0x02, 0, 0, &opus_head));
        ogg.extend_from_slice(&build_ogg_page(0x00, 0, 1, &opus_tags));
        ogg.extend_from_slice(&build_ogg_page(0x04, 960, 2, &opus_packet));

        let mut source = super::OpusSource::new(Box::new(std::io::Cursor::new(ogg)), "audio/ogg")
            .expect("valid minimal Ogg Opus stream");
        let total = source.total_duration().expect("ogg duration");

        // Seeking to and past the declared duration saturates to EOF without returning an error.
        source.try_seek(total).expect("seek to exact duration saturates");
        assert!(source.next().is_none());
        source
            .try_seek(total + Duration::from_secs(5))
            .expect("seek past duration saturates");
        assert!(source.next().is_none());

        // Seeking back to 0 must still recover playback.
        source.try_seek(Duration::ZERO).expect("seek back to start");
        assert!(source.next().is_some());
    }
}
