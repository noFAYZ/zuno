/*!
 * Native decode and output.
 *
 * symphonia decodes, cpal plays, rodio wires the two together and resamples to whatever the
 * output device wants. This exists to replace the hidden `youtube.com` IFrame — a whole
 * subframe process, roughly 90 MB — and the `<audio>` element behind it.
 *
 * Two sinks stand in for the two IFrame decks. The next track is decoded and appended to the
 * standby sink while the current one is still playing, so a handover is a volume ramp between
 * two live sinks rather than a stop followed by a load. That is what makes gapless and
 * crossfade work here, which they never did on the `<audio>` path.
 *
 * Everything runs on one owned thread behind a channel. cpal's stream handle is not `Send` on
 * every backend and Tauri state must be, so nothing but the `Sender` leaves this module. The
 * same thread runs the position tick out of its own `recv_timeout`, rather than a second thread
 * contending for the same state.
 */

use std::io::{self, Read, Seek, SeekFrom};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use audio_stretch::AudioStretch;
use rodio::cpal::{Error as StreamError, ErrorKind};
use rodio::stream::{DeviceSinkBuilder, MixerDeviceSink};
use rodio::{DeviceTrait, Player, Source};
use serde::Serialize;
use symphonia::core::io::MediaSource;
use tauri::{AppHandle, Emitter};

use crate::MediaBuffer;

/// How often position is reported and the end of a track is checked for.
///
/// Matches `TRANSITION_TICK_MS` in `PlayerController`, which is what consumes it — a faster
/// feed would be redundant, a slower one would make the progress bar visibly step.
const TICK: Duration = Duration::from_millis(250);

/// Ramp granularity during a crossfade. 50 steps a second is well below what the ear resolves
/// as stepping, and the thread is otherwise idle.
const FADE_STEP: Duration = Duration::from_millis(20);

/// How often an armed gapless handover checks whether the active deck ran dry.
const GAPLESS_POLL: Duration = Duration::from_millis(5);

/// How long a decoder read waits for bytes that have not landed yet before giving up.
const READ_TIMEOUT: Duration = Duration::from_secs(20);
/// Poll interval while waiting on the download. Short enough to be inaudible.
const READ_POLL: Duration = Duration::from_millis(10);

/// A stream that dies sooner than this after opening is a device that will not come back by
/// reopening it, so loads refuse for this long instead of walking the queue through it.
const STREAM_RETRY_WINDOW: Duration = Duration::from_secs(10);

/// A decoded stream ready to be handed to a deck. rodio resamples it to the device's rate.
pub(crate) type BoxedSource = Box<dyn Source + Send>;

/// Longest stretch the mixer goes without re-reading a deck's rate: ~85 ms at 48 kHz.
const SPAN_FRAMES: usize = 4_096;

/**
 * Gives a source bounded spans, so rodio's mixer keeps re-reading its sample rate.
 *
 * The mixer resamples a deck through one converter that reads the rate only at a span boundary,
 * and Opus reports none, so it was read once per deck: a deck that first played 44.1 kHz played
 * every later 48 kHz track 9% fast and sharp (#72, #177), and `Player::set_speed`, which works by
 * changing the reported rate, never applied (#184).
 */
struct Respan {
    inner: BoxedSource,
    left: usize,
}

impl Respan {
    fn new(inner: BoxedSource) -> Self {
        let left = SPAN_FRAMES * inner.channels().get() as usize;
        Self { inner, left }
    }
}

impl Iterator for Respan {
    type Item = rodio::Sample;

    #[inline]
    fn next(&mut self) -> Option<Self::Item> {
        let sample = self.inner.next()?;
        self.left = match self.left {
            0 | 1 => SPAN_FRAMES * self.inner.channels().get() as usize,
            left => left - 1,
        };
        Some(sample)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.inner.size_hint()
    }
}

impl Source for Respan {
    fn current_span_len(&self) -> Option<usize> {
        Some(self.inner.current_span_len().map_or(self.left, |len| len.min(self.left)))
    }

    fn channels(&self) -> rodio::ChannelCount {
        self.inner.channels()
    }

    fn sample_rate(&self) -> rodio::SampleRate {
        self.inner.sample_rate()
    }

    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }

    fn try_seek(&mut self, position: Duration) -> Result<(), rodio::source::SeekError> {
        self.inner.try_seek(position)
    }
}

/// Tempo factor used by `Stretch`, stored as f32 bits.
static TEMPO: AtomicU32 = AtomicU32::new(0x3f80_0000);

/// Number of source samples played, independent of playback speed.
type Clock = Arc<AtomicU64>;

/// Frames processed per block (about 21 ms at 48 kHz).
const STRETCH_CHUNK_FRAMES: usize = 1_024;
/// Minimum tempo ratio reachable by combining min speed (0.25x) with max pitch (2.0x).
const MIN_TEMPO: f32 = 0.125;
/// Maximum tempo ratio reachable by combining max speed (4.0x) with min pitch (0.5x).
const MAX_TEMPO: f32 = 8.0;

fn sanitize_tempo(tempo: f32) -> f32 {
    if !tempo.is_finite() || tempo <= 0.0 {
        1.0
    } else {
        tempo.clamp(MIN_TEMPO, MAX_TEMPO)
    }
}

/// Clamps `speed` and `pitch` and computes the compensating `Stretch` tempo.
fn rate_components(speed: f32, pitch: f32) -> (f32, f32, f32) {
    let clamped_speed = if speed.is_finite() { speed.clamp(0.25, 4.0) } else { 1.0 };
    let clamped_pitch = if pitch.is_finite() { pitch.clamp(0.5, 2.0) } else { 1.0 };
    // Pitch resamples, which changes tempo too; the stretch makes up the rest.
    let tempo = sanitize_tempo(clamped_speed / clamped_pitch);
    (clamped_speed, clamped_pitch, tempo)
}

/// Makes `AudioStretch` safe to move between threads while its custom map is unused.
struct SendStretcher(AudioStretch<f32>);

// SAFETY: The only non-Send field is the optional custom frequency map. We never set it,
// so it stays empty and the remaining fields are Send.
unsafe impl Send for SendStretcher {}

struct StretchEngine {
    stretcher: SendStretcher,
    channels: usize,
    in_planar: Vec<Vec<f32>>,
    out_planar: Vec<Vec<f32>>,
    out_interleaved: Vec<f32>,
    out_pos: usize,
    /// Song samples represented by each output sample in `out_interleaved`.
    out_song_step: f64,
    /// Keeps fractional frames between blocks to avoid tempo drift.
    out_ratio_acc: f64,
    primed: bool,
    /// Song frames currently buffered inside the stretcher's STFT window.
    in_flight_frames: f64,
    inner_eof: bool,
    flushed: bool,
    draining_to_direct: bool,
}

impl StretchEngine {
    fn new(channels: usize, sample_rate: u32) -> Self {
        let mut stretcher = AudioStretch::<f32>::new();
        stretcher.preset_default(channels, sample_rate as f32, false);
        stretcher.set_transpose_factor(1.0, 0.0);

        let max_buf = stretcher
            .output_seek_length(8.0)
            .max(STRETCH_CHUNK_FRAMES)
            .max(1);
        Self {
            stretcher: SendStretcher(stretcher),
            channels,
            in_planar: vec![vec![0.0; max_buf]; channels],
            out_planar: vec![vec![0.0; max_buf * 4]; channels],
            out_interleaved: Vec::with_capacity(max_buf * channels * 2),
            out_pos: 0,
            out_song_step: 1.0,
            out_ratio_acc: 0.0,
            primed: false,
            in_flight_frames: 0.0,
            inner_eof: false,
            flushed: false,
            draining_to_direct: false,
        }
    }

    fn reset(&mut self) {
        self.stretcher.0.reset();
        self.out_interleaved.clear();
        self.out_pos = 0;
        self.out_song_step = 1.0;
        self.out_ratio_acc = 0.0;
        self.primed = false;
        self.in_flight_frames = 0.0;
        self.inner_eof = false;
        self.flushed = false;
        self.draining_to_direct = false;
    }

    fn ensure_in_capacity(&mut self, frames: usize) {
        if self.in_planar[0].len() < frames {
            for ch in &mut self.in_planar {
                ch.resize(frames, 0.0);
            }
        }
    }

    fn ensure_out_capacity(&mut self, frames: usize) {
        if self.out_planar[0].len() < frames {
            for ch in &mut self.out_planar {
                ch.resize(frames, 0.0);
            }
        }
    }

    /// Reads up to `max_frames` complete frames from the source.
    fn pull_frames(
        &mut self,
        inner: &mut BoxedSource,
        max_frames: usize,
        input_samples_cursor: &mut u64,
    ) -> usize {
        self.ensure_in_capacity(max_frames);
        let mut got = 0;
        while got < max_frames {
            let Some(first) = inner.next() else {
                self.inner_eof = true;
                break;
            };
            self.in_planar[0][got] = first;
            let mut complete = true;
            for ch in 1..self.channels {
                if let Some(sample) = inner.next() {
                    self.in_planar[ch][got] = sample;
                } else {
                    self.inner_eof = true;
                    complete = false;
                    break;
                }
            }
            if !complete {
                break;
            }
            *input_samples_cursor += self.channels as u64;
            got += 1;
        }
        got
    }

    fn append_interleaved(out: &mut Vec<f32>, planar: &[Vec<f32>], frames: usize) {
        for f in 0..frames {
            for ch in planar {
                out.push(ch[f]);
            }
        }
    }

    fn push_output(&mut self, frames: usize, song_frames_covered: f64) {
        self.out_interleaved.clear();
        self.out_pos = 0;
        Self::append_interleaved(&mut self.out_interleaved, &self.out_planar, frames);
        self.out_song_step = if frames > 0 {
            song_frames_covered / frames as f64
        } else {
            0.0
        };
    }

    fn append_tail(&mut self, tail_frames: usize, rate: f32) {
        if tail_frames == 0 {
            return;
        }
        let mut tail_planar = vec![vec![0.0f32; tail_frames]; self.channels];
        self.stretcher
            .0
            .flush_with_rate(&mut tail_planar, tail_frames, rate);
        Self::append_interleaved(&mut self.out_interleaved, &tail_planar, tail_frames);
    }

    fn flush_remaining(&mut self, rate: f32) -> bool {
        if self.flushed || self.in_flight_frames <= 0.0 {
            return false;
        }
        let tail_frames = ((self.in_flight_frames / rate as f64).round() as usize).max(1);
        self.ensure_out_capacity(tail_frames);
        self.stretcher
            .0
            .flush_with_rate(&mut self.out_planar, tail_frames, rate);
        let covered = self.in_flight_frames;
        self.in_flight_frames = 0.0;
        self.flushed = true;
        self.push_output(tail_frames, covered);
        true
    }

    /// Creates the next output block. Returns `false` when playback has ended.
    fn fill_next_block(
        &mut self,
        inner: &mut BoxedSource,
        tempo: f32,
        input_samples_cursor: &mut u64,
    ) -> bool {
        if self.draining_to_direct {
            return self.flush_remaining(1.0);
        }

        if !self.primed {
            let seek_len = self.stretcher.0.output_seek_length(tempo);
            let got = self.pull_frames(inner, seek_len, input_samples_cursor);
            if got == 0 {
                return false;
            }
            self.stretcher.0.reset();
            if got < seek_len {
                // Pad short tracks so the stretcher can start, then output only real audio.
                for ch in 0..self.channels {
                    self.in_planar[ch][got..seek_len].fill(0.0);
                }
                self.stretcher.0.output_seek(&self.in_planar, seek_len);
                let out_frames = ((got as f64 / tempo as f64).round() as usize).max(1);
                self.ensure_out_capacity(out_frames);
                self.stretcher
                    .0
                    .flush_with_rate(&mut self.out_planar, out_frames, tempo);
                self.primed = true;
                self.in_flight_frames = 0.0;
                self.flushed = true;
                self.push_output(out_frames, got as f64);
                return true;
            }
            self.stretcher.0.output_seek(&self.in_planar, seek_len);
            self.primed = true;
            self.in_flight_frames = seek_len as f64;
        }

        if self.inner_eof {
            return self.flush_remaining(tempo);
        }

        let got = self.pull_frames(inner, STRETCH_CHUNK_FRAMES, input_samples_cursor);
        if got == 0 {
            return self.flush_remaining(tempo);
        }

        let target_out = got as f64 / tempo as f64 + self.out_ratio_acc;
        let out_frames = (target_out.round() as usize).max(1);
        self.out_ratio_acc = target_out - out_frames as f64;
        self.ensure_out_capacity(out_frames);
        self.stretcher
            .0
            .process(&self.in_planar, got, &mut self.out_planar, out_frames);
        self.push_output(out_frames, got as f64);

        if self.inner_eof && !self.flushed && self.in_flight_frames > 0.0 {
            let tail_frames = ((self.in_flight_frames / tempo as f64).round() as usize).max(1);
            self.append_tail(tail_frames, tempo);
            let total_out = out_frames + tail_frames;
            self.out_song_step = (got as f64 + self.in_flight_frames) / total_out as f64;
            self.in_flight_frames = 0.0;
            self.flushed = true;
        }
        true
    }
}

enum Stage {
    Direct,
    Stretched,
}

/**
 * Changes tempo without changing pitch. The player's speed control changes both, so this
 * applies the remaining tempo adjustment. At 1x, samples pass through unchanged.
 */
struct Stretch {
    inner: BoxedSource,
    clock: Clock,
    samples_per_sec: f64,
    song_samples_cursor: f64,
    input_samples_cursor: u64,
    engine: Option<Box<StretchEngine>>,
    stage: Stage,
    tempo: f32,
    channels: rodio::ChannelCount,
    sample_rate: rodio::SampleRate,
    frame_position: usize,
}

impl Stretch {
    fn new(inner: BoxedSource, clock: Clock, samples_per_sec: f64) -> Self {
        let (channels, sample_rate) = (inner.channels(), inner.sample_rate());
        Self {
            inner,
            clock,
            samples_per_sec,
            song_samples_cursor: 0.0,
            input_samples_cursor: 0,
            engine: None,
            stage: Stage::Direct,
            tempo: 1.0,
            channels,
            sample_rate,
            frame_position: 0,
        }
    }

    fn retarget(&mut self, tempo: f32) {
        self.tempo = tempo;
        match self.stage {
            Stage::Direct if tempo != 1.0 => {
                if self.engine.is_none() {
                    self.engine = Some(Box::new(StretchEngine::new(
                        self.channels.get() as usize,
                        self.sample_rate.get(),
                    )));
                }
                if let Some(engine) = self.engine.as_deref_mut() {
                    engine.reset();
                }
                self.stage = Stage::Stretched;
            }
            Stage::Stretched if tempo == 1.0 => {
                if let Some(engine) = self.engine.as_deref_mut() {
                    engine.draining_to_direct = true;
                }
            }
            Stage::Stretched => {
                if let Some(engine) = self.engine.as_deref_mut() {
                    engine.draining_to_direct = false;
                    if engine.flushed {
                        engine.primed = false;
                        engine.flushed = false;
                    }
                }
            }
            Stage::Direct => {}
        }
    }

    fn store_clock(&self) {
        let clamped = (self.song_samples_cursor.round() as u64).min(self.input_samples_cursor);
        self.clock.store(clamped, Ordering::Relaxed);
    }
}

impl Iterator for Stretch {
    type Item = rodio::Sample;

    #[inline]
    fn next(&mut self) -> Option<Self::Item> {
        // Change modes only between frames so left and right channels stay aligned.
        if self.frame_position == 0 {
            let tempo = sanitize_tempo(f32::from_bits(TEMPO.load(Ordering::Relaxed)));
            if tempo != self.tempo {
                self.retarget(tempo);
            }
        }

        let sample = match self.stage {
            Stage::Direct => {
                let sample = self.inner.next()?;
                self.input_samples_cursor += 1;
                self.song_samples_cursor += 1.0;
                self.store_clock();
                sample
            }
            Stage::Stretched => loop {
                let engine = self.engine.as_deref_mut()?;
                if engine.out_pos < engine.out_interleaved.len() {
                    let sample = engine.out_interleaved[engine.out_pos];
                    engine.out_pos += 1;
                    self.song_samples_cursor += engine.out_song_step;
                    self.store_clock();
                    break sample;
                }
                if !engine.fill_next_block(
                    &mut self.inner,
                    self.tempo,
                    &mut self.input_samples_cursor,
                ) {
                    if engine.draining_to_direct {
                        engine.reset();
                        self.stage = Stage::Direct;
                        let sample = self.inner.next()?;
                        self.input_samples_cursor += 1;
                        self.song_samples_cursor += 1.0;
                        self.store_clock();
                        break sample;
                    }
                    return None;
                }
            },
        };

        self.frame_position = (self.frame_position + 1) % self.channels.get() as usize;
        Some(sample)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        match self.stage {
            Stage::Direct => self.inner.size_hint(),
            Stage::Stretched => {
                let buffered = self
                    .engine
                    .as_ref()
                    .map_or(0, |engine| engine.out_interleaved.len().saturating_sub(engine.out_pos));
                (buffered, None)
            }
        }
    }
}

impl Source for Stretch {
    fn current_span_len(&self) -> Option<usize> {
        match self.stage {
            Stage::Direct => self.inner.current_span_len(),
            Stage::Stretched => None,
        }
    }
    fn channels(&self) -> rodio::ChannelCount {
        self.channels
    }
    fn sample_rate(&self) -> rodio::SampleRate {
        self.sample_rate
    }
    fn total_duration(&self) -> Option<Duration> {
        None
    }
    /// Rodio passes the seek position in playback time; convert it back to source time.
    fn try_seek(&mut self, position: Duration) -> Result<(), rodio::source::SeekError> {
        let tempo = sanitize_tempo(f32::from_bits(TEMPO.load(Ordering::Relaxed)));
        if tempo != self.tempo {
            self.retarget(tempo);
        }
        let song_pos = if self.tempo == 1.0 {
            position
        } else {
            position.mul_f32(self.tempo)
        };
        self.inner.try_seek(song_pos)?;

        let target_samples = song_pos.as_secs_f64() * self.samples_per_sec;
        self.song_samples_cursor = target_samples;
        self.input_samples_cursor = target_samples.round() as u64;
        self.clock.store(self.input_samples_cursor, Ordering::Relaxed);
        self.frame_position = 0;

        if let Some(engine) = self.engine.as_deref_mut() {
            engine.reset();
        }
        self.stage = if self.tempo == 1.0 {
            Stage::Direct
        } else {
            Stage::Stretched
        };
        Ok(())
    }
}

/// A deck's player, paused. Fresh per track: a reused one resamples at the previous track's
/// rate until its first span ends, so 48 kHz Opus after a 44.1 kHz track played sharp (#72).
fn paused_player(mixer: &rodio::mixer::Mixer) -> Player {
    let player = Player::connect_new(mixer);
    player.pause();
    player
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PositionEvent {
    track_id: String,
    position_sec: f64,
    duration_sec: f64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EndedEvent {
    track_id: String,
}

/**
 * A `Read + Seek` view over a body that is still downloading.
 *
 * This is what lets the first sample play before the last byte arrives: the decoder reads the
 * container header out of the head chunk while the rest is still in flight. `MediaBuffer` only
 * reports its contiguous prefix, so a read never sees a hole — it waits for one to fill.
 *
 * ponytail: the wait happens on rodio's mixing thread, so a connection that falls behind
 * playback is an audible stall rather than a dropped track. Move decoding onto its own thread
 * behind a bounded channel if that ever shows up in practice; with a 128 KiB head chunk and a
 * ~160 kbps stream there is a large margin.
 */
pub(crate) struct BufferReader {
    buffer: Arc<Mutex<MediaBuffer>>,
    position: usize,
}

impl BufferReader {
    pub(crate) fn new(buffer: Arc<Mutex<MediaBuffer>>) -> Self {
        Self { buffer, position: 0 }
    }

    /// `(contiguous_len, total, failed)` — read under one lock so the three cannot disagree.
    fn state(&self) -> io::Result<(usize, usize, bool)> {
        let guard = self
            .buffer
            .lock()
            .map_err(|_| io::Error::other("audio buffer lock poisoned"))?;
        Ok((guard.contiguous_len(), guard.total, guard.failed))
    }
}

impl Read for BufferReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }

        let deadline = Instant::now() + READ_TIMEOUT;
        loop {
            let (available, total, failed) = self.state()?;

            if self.position >= total {
                return Ok(0);
            }
            if available > self.position {
                let want = out.len().min(available.min(total) - self.position);
                // Straight into the decoder's buffer: one copy, no intermediate Vec per read.
                let copied = self
                    .buffer
                    .lock()
                    .map_err(|_| io::Error::other("audio buffer lock poisoned"))?
                    .read_into(self.position, &mut out[..want]);
                self.position += copied;
                return Ok(copied);
            }
            /*
             * A failed download reports EOF rather than an error. The decoder then finishes the
             * frames it already has and the track ends early, which is a truncated song instead
             * of a dead sink that never reports `ended` and hangs the queue.
             */
            if failed {
                return Ok(0);
            }
            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "timed out waiting for audio bytes",
                ));
            }
            std::thread::sleep(READ_POLL);
        }
    }
}

/**
 * Seekable and self-describing, so symphonia can probe a container it is still downloading.
 *
 * `byte_len` comes from the URL's own `clen` rather than from what has arrived — the demuxer
 * uses it to locate the tail of a Matroska file, and answering with the current fill would
 * point it at the middle of the download.
 */
impl MediaSource for BufferReader {
    fn is_seekable(&self) -> bool {
        true
    }

    fn byte_len(&self) -> Option<u64> {
        self.state().ok().map(|(_, total, _)| total as u64)
    }
}

impl Seek for BufferReader {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        let (_, total, _) = self.state()?;
        let target = match from {
            SeekFrom::Start(offset) => offset as i64,
            SeekFrom::Current(delta) => self.position as i64 + delta,
            SeekFrom::End(delta) => total as i64 + delta,
        };
        if target < 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "seek before the start of the audio body",
            ));
        }
        /*
         * Seeking past what has arrived is allowed and does not wait. The next `read` is where
         * the wait belongs — symphonia probes by seeking around the container, and blocking on
         * a seek it may never read from would stall a load for no reason.
         */
        self.position = (target as usize).min(total);
        Ok(self.position as u64)
    }
}

/**
 * Whether the bytes behind a deck are still arriving.
 *
 * A deck is loaded as soon as the decoder can read the container header, which is the head of
 * the first chunk — the rest of the file is still downloading behind it. When that download
 * fails there is nothing about the deck itself that looks wrong: it holds a real source with a
 * real duration, and it will play the seconds it has and then simply stop.
 *
 * A closure rather than a field, because what "still arriving" means belongs to whoever opened
 * the reader. `lib.rs` builds one over the `MediaBuffer` for streams; offline and local files
 * have no such failure mode and pass `None`.
 */
pub(crate) type DeckHealth = Arc<dyn Fn() -> bool + Send + Sync>;

struct Deck {
    sink: Player,
    track_id: Option<String>,
    duration_sec: f64,
    health: Option<DeckHealth>,
    clock: Clock,
    samples_per_sec: f64,
}

impl Deck {
    fn clear(&mut self) {
        self.sink.stop();
        self.track_id = None;
        self.duration_sec = 0.0;
        self.health = None;
        self.clock = Clock::default();
    }

    fn position_sec(&self) -> f64 {
        self.clock.load(Ordering::Relaxed) as f64 / self.samples_per_sec.max(1.0)
    }

    /// False only when a probe exists and says the source is broken. No probe means healthy.
    fn is_healthy(&self) -> bool {
        self.health.as_ref().is_none_or(|probe| probe())
    }
}

/// An in-progress crossfade. Held so the tick can advance it a step at a time instead of the
/// command loop sleeping through it and starving position events.
struct Fade {
    started_at: Instant,
    duration: Duration,
    /// The deck being faded out — already the standby by the time this exists.
    outgoing: usize,
}

pub(crate) enum Command {
    Load {
        track_id: String,
        source: BoxedSource,
        /// The provider's own duration, used when the container does not declare one — Opus in
        /// WebM usually does not, and a zero duration would break preload timing upstream.
        fallback_duration_sec: f64,
        decoded_duration_sec: Option<f64>,
        standby: bool,
        /// See `DeckHealth`. `None` for sources that cannot fail mid-playback.
        health: Option<DeckHealth>,
        reply: Sender<Result<f64, String>>,
    },
    Play(Sender<Result<(), String>>),
    Pause,
    Stop,
    Seek {
        seconds: f64,
        reply: Sender<Result<(), String>>,
    },
    Volume {
        volume: f32,
        muted: bool,
    },
    /// Speed keeps pitch, and pitch keeps speed (#186). Both are ratios, 1 being unchanged.
    Rate {
        speed: f32,
        pitch: f32,
    },
    /// Reopens the stream on a different device, `None` for the OS default. Both decks are lost
    /// with the old stream — the caller reloads whatever was playing, the same way a track
    /// recovers from a dead connection elsewhere in this pipeline.
    SetOutputDevice {
        id: Option<String>,
        reply: Sender<Result<(), String>>,
    },
    Transition {
        track_id: String,
        fade_ms: u64,
        reply: Sender<bool>,
    },
    /// Whether `track_id` is sitting decoded on the standby deck.
    HasStandby {
        track_id: String,
        reply: Sender<bool>,
    },
    DropStandby,
    /// The output stream of this generation died. Sent by the stream's own error callback.
    StreamFailed(u64),
    /// Stops and clears the active deck only, leaving the standby deck untouched.
    ///
    /// The narrow counterpart to `DropStandby`, and the one a cancelled *load* needs: `Stop`
    /// clears both decks, which is right for an actual stop but wrong for a skip that lands
    /// mid-load — it discarded whatever the standby was decoding for the track the skip was
    /// heading towards, so a preload could never survive a second click arriving before the
    /// first one finished.
    DropActive,
    /// Start the standby by itself the instant the active deck runs dry, if it holds this track.
    QueueNext(Option<String>),
}

/// The handle held as Tauri state. Cheap to clone, trivially `Send + Sync`.
pub(crate) struct NativeAudio {
    sender: Mutex<Option<Sender<Command>>>,
    app: AppHandle,
    /// Which device the next lazy thread start should open. Only consulted at startup — a
    /// change after that goes through `Command::SetOutputDevice` instead, via `set_output_device`.
    pending_device: Mutex<Option<String>>,
}

impl NativeAudio {
    pub(crate) fn new(app: AppHandle) -> Self {
        Self { sender: Mutex::new(None), app, pending_device: Mutex::new(None) }
    }

    /**
     * Starts the audio thread on first use.
     *
     * Deliberately lazy: opening an output device claims a real handle from the OS mixer, and a
     * user on the IFrame engine should never pay for one. A failure here is what a machine with
     * no working audio device reports, so it is surfaced rather than swallowed.
     */
    pub(crate) fn send(&self, command: Command) -> Result<(), String> {
        let mut slot = self
            .sender
            .lock()
            .map_err(|_| "native audio lock poisoned".to_string())?;

        // Stopping an engine that never started has nothing to do, and must not open a device.
        if slot.is_none() && matches!(command, Command::Stop) {
            return Ok(());
        }
        let command = match slot.as_ref() {
            Some(sender) => match sender.send(command) {
                Ok(()) => return Ok(()),
                // The thread died (a panic): start a fresh one rather than fail forever.
                Err(mpsc::SendError(command)) => command,
            },
            None => command,
        };

        let (tx, rx) = mpsc::channel();
        let (ready_tx, ready_rx) = mpsc::channel();
        let app = self.app.clone();
        let commands = tx.clone();
        let device = self
            .pending_device
            .lock()
            .map_err(|_| "native audio lock poisoned".to_string())?
            .clone();
        std::thread::Builder::new()
            .name("zuno-audio".into())
            .spawn(move || run(app, rx, commands, ready_tx, device))
            .map_err(|error| format!("audio thread failed to start: {error}"))?;
        ready_rx
            .recv()
            .map_err(|_| "audio thread stopped before it was ready".to_string())??;
        tx.send(command).map_err(|_| "audio thread is gone".to_string())?;
        *slot = Some(tx);
        Ok(())
    }

    /**
     * Sets which output device the engine writes to, `None` for the OS default.
     *
     * Before the thread exists this only records the preference for the next lazy start — it
     * does not claim a device handle early, the same laziness `send` documents above. Once the
     * thread is running, a change hot-swaps the live stream; `pending_device` is still kept
     * current for a thread restarted after a panic.
     */
    pub(crate) fn set_output_device(&self, id: Option<String>) -> Result<(), String> {
        // Recorded either way, so a thread started or restarted later opens the latest choice.
        *self
            .pending_device
            .lock()
            .map_err(|_| "native audio lock poisoned".to_string())? = id.clone();
        let sender = self
            .sender
            .lock()
            .map_err(|_| "native audio lock poisoned".to_string())?
            .clone();
        let Some(sender) = sender else { return Ok(()) };

        let (tx, rx) = mpsc::channel();
        // A dead thread is fine: the next command restarts it on the device recorded above.
        if sender.send(Command::SetOutputDevice { id, reply: tx }).is_err() {
            return Ok(());
        }
        rx.recv().map_err(|_| "audio thread dropped the request".to_string())?
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AudioOutputDevice {
    /// `DeviceId::to_string()` — opaque, and the only part of this that round-trips through
    /// `open_device_sink`. A device's name is not guaranteed unique or stable across a
    /// reconnect on every backend; its id is what cpal documents as surviving both.
    id: String,
    name: String,
    is_default: bool,
}

/**
 * Enumerates cpal output devices.
 *
 * Pure enumeration, not routed through the audio thread — it never opens a device, so an
 * IFrame-only user never pays for one just to see the dropdown, and it works before the thread
 * has ever started.
 */
pub(crate) fn list_output_devices() -> Result<Vec<AudioOutputDevice>, String> {
    // When a sound server owns the hardware, its own sink list is the truth about what's
    // actually plugged in (it already does jack-sensing); raw ALSA per-card enumeration below
    // can't tell a live port from an empty one and duplicates what the server already presents.
    #[cfg(target_os = "linux")]
    if let Some(sinks) = pipewire_sinks() {
        return Ok(sinks);
    }

    use rodio::cpal::traits::HostTrait;

    let host = rodio::cpal::default_host();
    let default_id = host.default_output_device().and_then(|device| device.id().ok());
    let devices = host
        .output_devices()
        .map_err(|error| format!("failed to list audio output devices: {error}"))?;

    Ok(devices
        .filter_map(|device| {
            let id = device.id().ok()?;
            let id_string = id.to_string();
            #[cfg(target_os = "linux")]
            if is_alsa_plugin_noise(&id_string) {
                return None;
            }
            let name = device.description().ok()?.name().to_string();
            let is_default = default_id.as_ref() == Some(&id);
            Some(AudioOutputDevice { id: id_string, name, is_default })
        })
        .collect())
}

/// ALSA registers dozens of generic "type" PCMs — rate converters, plugin wrappers, and
/// per-card surround/iec958 variants most cards don't actually support — globally in
/// alsa.conf regardless of what hardware is plugged in, and cpal's hint enumeration surfaces
/// every one of them. On top of that, cpal's physical-device probe re-adds every card as raw
/// `hw:`/`plughw:` entries, duplicating the friendly `sysdefault:`/`hdmi:` hints for the same
/// hardware. This keeps only the handful of genuinely distinct, selectable outputs (default,
/// pulse/pipewire, and each card's sysdefault:/typed hint) and drops the rest.
///
/// ponytail: excluding `hw`/`plughw` outright assumes every card also gets a friendly hint
/// (true for the stock alsa.conf `sysdefault` auto-config). A card with no such hint would
/// become unselectable — if that surfaces, add it back only when its CARD= has no other entry.
#[cfg(target_os = "linux")]
fn is_alsa_plugin_noise(id: &str) -> bool {
    const NOISY_TYPES: &[&str] = &[
        "null", "jack", "oss", "speex", "speexrate", "lavrate", "samplerate", "upmix", "vdownmix",
        "surround21", "surround40", "surround41", "surround50", "surround51", "surround71",
        "iec958", "spdif", "usbstream", "dmix", "dsnoop", "front", "rear", "center_lfe", "side",
        "modem", "phoneline", "shm", "tee", "file", "empty", "rate", "route", "mulaw", "alaw",
        "adpcm", "plug", "multi", "ladspa", "asym", "hw", "plughw",
    ];
    let type_name = id.split(':').next().unwrap_or(id);
    NOISY_TYPES.contains(&type_name)
}

#[cfg(all(test, target_os = "linux"))]
mod alsa_device_filter_tests {
    use super::is_alsa_plugin_noise;

    #[test]
    fn drops_alsa_plugin_and_virtual_types() {
        assert!(is_alsa_plugin_noise("null"));
        assert!(is_alsa_plugin_noise("surround51:CARD=PCH,DEV=0"));
        assert!(is_alsa_plugin_noise("iec958:CARD=PCH,DEV=0"));
        assert!(is_alsa_plugin_noise("usbstream:CARD=Device"));
        assert!(is_alsa_plugin_noise("front:CARD=PCH,DEV=0"));
        // Raw hw:/plughw: duplicate the friendly sysdefault:/hdmi: hints for the same card.
        assert!(is_alsa_plugin_noise("hw:CARD=PCH,DEV=0"));
        assert!(is_alsa_plugin_noise("plughw:CARD=PCH,DEV=0"));
    }

    #[test]
    fn keeps_genuinely_selectable_outputs() {
        assert!(!is_alsa_plugin_noise("default"));
        assert!(!is_alsa_plugin_noise("pulse"));
        assert!(!is_alsa_plugin_noise("pipewire"));
        assert!(!is_alsa_plugin_noise("sysdefault:CARD=PCH"));
        assert!(!is_alsa_plugin_noise("hdmi:CARD=HDMI,DEV=0"));
    }
}

/// Prefix marking an id as a PipeWire/PulseAudio sink name rather than a cpal `DeviceId` — the
/// two live in different namespaces and `open_device_sink` needs to tell them apart.
#[cfg(target_os = "linux")]
const PIPEWIRE_SINK_ID_PREFIX: &str = "pipewire-sink:";

/// Sink list from `pactl`, when a sound server is running. `None` means no server (or `pactl`
/// missing) — falls back to raw ALSA enumeration.
#[cfg(target_os = "linux")]
fn pipewire_sinks() -> Option<Vec<AudioOutputDevice>> {
    let output = std::process::Command::new("pactl")
        .args(["-f", "json", "list", "sinks"])
        .output()
        .ok()?;
    let sinks = serde_json::from_slice::<serde_json::Value>(&output.stdout).ok()?;
    let sinks = sinks.as_array().filter(|sinks| !sinks.is_empty())?;

    let default_name = std::process::Command::new("pactl")
        .arg("get-default-sink")
        .output()
        .ok()
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string());

    Some(
        sinks
            .iter()
            .filter_map(|sink| {
                let name = sink.get("name")?.as_str()?;
                let description = sink.get("description").and_then(|d| d.as_str()).unwrap_or(name);
                Some(AudioOutputDevice {
                    id: format!("{PIPEWIRE_SINK_ID_PREFIX}{name}"),
                    name: description.to_string(),
                    is_default: default_name.as_deref() == Some(name),
                })
            })
            .collect(),
    )
}

/// Steers our own stream to `sink_name` after it's already open on whatever the server picked.
/// The ALSA "pulse"/"pipewire" virtual device cpal opens can't target a specific sink by name —
/// that's a sound-server-level move, done here via `pactl` rather than at open time.
///
/// A failure here is never fatal: the stream keeps playing on the server's chosen sink, same as
/// before the user picked a different one, which is a smaller surprise than losing audio.
#[cfg(target_os = "linux")]
fn move_our_stream_to_pipewire_sink(sink_name: &str) {
    // ponytail: bounded retry rather than a proper "client registered" signal — PipeWire needs
    // a moment after the stream opens before our sink-input shows up in its graph.
    for attempt in 0..10 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(50));
        }
        let Some(sink_input_id) = our_sink_input_id() else { continue };
        let moved = std::process::Command::new("pactl")
            .args(["move-sink-input", &sink_input_id.to_string(), sink_name])
            .status()
            .is_ok_and(|status| status.success());
        if moved {
            return;
        }
    }
    eprintln!(
        "[internal][tauri][warn] failed to move audio stream to pipewire sink sink={sink_name}"
    );
}

/// The freshest sink-input whose client name is ours — cpal opens a brand new PipeWire client
/// on every device switch, so the highest index among ours is the one that was just opened.
#[cfg(target_os = "linux")]
fn our_sink_input_id() -> Option<u64> {
    let output = std::process::Command::new("pactl")
        .args(["-f", "json", "list", "sink-inputs"])
        .output()
        .ok()?;
    let inputs = serde_json::from_slice::<serde_json::Value>(&output.stdout).ok()?;
    inputs
        .as_array()?
        .iter()
        .filter(|input| {
            input
                .get("properties")
                .and_then(|props| props.get("application.name"))
                .and_then(|name| name.as_str())
                .is_some_and(|name| name.contains(env!("CARGO_PKG_NAME")))
        })
        .filter_map(|input| input.get("index")?.as_u64())
        .max()
}

/**
 * Opens the sink for `id`, or the OS default when `id` is `None`.
 *
 * A device id that no longer resolves — unplugged, a saved choice from a machine that changed
 * underneath it — falls back to the default rather than refusing outright. The alternative is a
 * stored preference from weeks ago turning into silence the user has to notice and go fix in
 * settings, which is a worse failure than picking a device for them.
 */
fn open_device_sink(
    id: Option<&str>,
    on_error: impl FnMut(StreamError) + Send + 'static,
) -> Result<MixerDeviceSink, String> {
    #[cfg(target_os = "linux")]
    if let Some(sink_name) = id.and_then(|id| id.strip_prefix(PIPEWIRE_SINK_ID_PREFIX)) {
        let stream = open_default_sink(on_error)?;
        move_our_stream_to_pipewire_sink(sink_name);
        return Ok(stream);
    }

    let device = id.and_then(|id| {
        let device = find_output_device(id);
        if device.is_none() {
            eprintln!(
                "[internal][tauri][warn] native_audio output device not found, using default id={}",
                id
            );
        }
        device
    });

    match device {
        Some(device) => DeviceSinkBuilder::from_device(device)
            .and_then(|builder| builder.with_error_callback(on_error).open_stream())
            .map_err(|error| format!("failed to open audio output device: {error}")),
        None => open_default_sink(on_error),
    }
}

// ponytail: rodio's fallback to another device keeps its own logging callback, so a stream on
// a fallback device is not recovered. Reimplement `open_default_sink` if that ever matters.
fn open_default_sink(
    on_error: impl FnMut(StreamError) + Send + 'static,
) -> Result<MixerDeviceSink, String> {
    DeviceSinkBuilder::from_default_device()
        .and_then(|builder| builder.with_error_callback(on_error).open_stream())
        .or_else(|_| DeviceSinkBuilder::open_default_sink())
        .map_err(|error| format!("no audio output device: {error}"))
}

fn stream_failure_reporter(
    commands: Sender<Command>,
    generation: u64,
) -> impl FnMut(StreamError) + Send + 'static {
    let mut reported = false;
    move |error| {
        // cpal recovers underruns itself. Anything else leaves the stream dead, and on ALSA it
        // reports that POLLERR in a tight loop until the stream is dropped (#154).
        if error.kind() == ErrorKind::Xrun || reported {
            return;
        }
        reported = true;
        eprintln!("[internal][tauri][warn] native_audio stream failed: {error}");
        let _ = commands.send(Command::StreamFailed(generation));
    }
}

/// Opens `id` with two fresh, paused decks on it. The stream reports its own death once, as
/// `StreamFailed(generation)`.
fn open_output(
    id: Option<&str>,
    commands: Sender<Command>,
    generation: u64,
) -> Result<(MixerDeviceSink, [Deck; 2]), String> {
    let stream = open_device_sink(id, stream_failure_reporter(commands, generation))?;
    let deck = || Deck {
        sink: paused_player(stream.mixer()),
        track_id: None,
        duration_sec: 0.0,
        health: None,
        clock: Clock::default(),
        samples_per_sec: 1.0,
    };
    let decks = [deck(), deck()];
    Ok((stream, decks))
}

fn find_output_device(id: &str) -> Option<rodio::Device> {
    use rodio::cpal::traits::HostTrait;

    let id: rodio::cpal::DeviceId = id.parse().ok()?;
    rodio::cpal::default_host().device_by_id(&id)
}

/// Sends a command and waits for its reply, mapping a dead thread to an error rather than a
/// hang. Every reply channel in `Command` is a one-shot, so a single `recv` is the whole
/// protocol.
pub(crate) fn request<T>(
    state: &NativeAudio,
    build: impl FnOnce(Sender<T>) -> Command,
) -> Result<T, String> {
    let (tx, rx) = mpsc::channel();
    state.send(build(tx))?;
    rx.recv()
        .map_err(|_| "audio thread dropped the request".to_string())
}

fn run(
    app: AppHandle,
    rx: Receiver<Command>,
    commands: Sender<Command>,
    ready: Sender<Result<(), String>>,
    initial_device: Option<String>,
) {
    let (stream, decks) = match open_output(initial_device.as_deref(), commands.clone(), 0) {
        Ok(output) => output,
        Err(error) => {
            let _ = ready.send(Err(error));
            return;
        }
    };

    let mut engine = Engine {
        app,
        stream: Some(stream),
        device_id: initial_device,
        commands,
        generation: 0,
        opened_at: Instant::now(),
        reopen_after: None,
        lost_track: None,
        decks,
        active: 0,
        volume: 1.0,
        muted: false,
        speed: 1.0,
        pitch: 1.0,
        playing: false,
        fade: None,
        queued: None,
    };

    if ready.send(Ok(())).is_err() {
        return;
    }

    let mut next_tick = Instant::now() + TICK;
    loop {
        let now = Instant::now();
        let until_tick = next_tick.saturating_duration_since(now);
        // A fade needs finer steps than the position tick, so whichever is due first wins.
        let timeout = if engine.fade.is_some() {
            until_tick.min(FADE_STEP)
        } else if engine.queued.is_some() {
            until_tick.min(GAPLESS_POLL)
        } else {
            until_tick
        };

        match rx.recv_timeout(timeout) {
            Ok(command) => {
                if engine.handle(command) {
                    return;
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            // Every sender is gone, which only happens at shutdown.
            Err(RecvTimeoutError::Disconnected) => return,
        }

        engine.advance_fade();
        engine.advance_gapless();
        if Instant::now() >= next_tick {
            engine.tick();
            next_tick = Instant::now() + TICK;
        }
    }
}

struct Engine {
    app: AppHandle,
    /// Dropping this closes the output device, so it outlives every deck connected to it.
    /// `None` once it has died, until the next load reopens it.
    stream: Option<MixerDeviceSink>,
    /// What to reopen, `None` for the OS default.
    device_id: Option<String>,
    /// Handed to each stream's error callback, the way back onto this thread.
    commands: Sender<Command>,
    /// Bumped per stream, so a late error from a replaced stream is ignored.
    generation: u64,
    opened_at: Instant,
    /// Loads refuse to reopen before this; see `STREAM_RETRY_WINDOW`.
    reopen_after: Option<Instant>,
    /// The track a paused deck lost with its stream, handed back for a reload on the next play.
    lost_track: Option<String>,
    decks: [Deck; 2],
    active: usize,
    volume: f32,
    muted: bool,
    speed: f32,
    pitch: f32,
    playing: bool,
    fade: Option<Fade>,
    /// See `Command::QueueNext`.
    queued: Option<String>,
}

impl Engine {
    fn standby(&self) -> usize {
        1 - self.active
    }

    fn output_volume(&self) -> f32 {
        if self.muted {
            0.0
        } else {
            self.volume
        }
    }

    /// Returns true when the thread should stop.
    fn handle(&mut self, command: Command) -> bool {
        match command {
            Command::Load {
                track_id,
                source,
                fallback_duration_sec,
                decoded_duration_sec,
                standby,
                health,
                reply,
            } => {
                if self.stream.is_none() {
                    let reopened = if self.reopen_after.is_some_and(|at| Instant::now() < at) {
                        Err("Audio output keeps failing. Try another output device or audio engine."
                            .to_string())
                    } else {
                        self.reopen(self.device_id.clone())
                    };
                    if let Err(error) = reopened {
                        let _ = reply.send(Err(error));
                        return false;
                    }
                }
                let index = if standby { self.standby() } else { self.active };
                if !standby {
                    // A fade against a deck that is being reloaded would ramp a track that is
                    // no longer there.
                    self.cancel_fade();
                    self.queued = None;
                }
                let duration = decoded_duration_sec
                    .filter(|value| *value > 0.0)
                    .unwrap_or(fallback_duration_sec)
                    .max(0.0);

                /*
                 * The standby is silent until a transition ramps it up. A deck that inherited
                 * the output volume would be audible the instant it was started, and a gapless
                 * swap starts it in the same tick it becomes active.
                 */
                let volume = if standby { 0.0 } else { self.output_volume() };
                let Some(stream) = self.stream.as_ref() else {
                    let _ = reply.send(Err("audio output is not open".to_string()));
                    return false;
                };

                let deck = &mut self.decks[index];
                // Replacing the player drops the old one, which stops it.
                deck.sink = paused_player(stream.mixer());
                deck.sink.set_volume(volume);
                deck.sink.set_speed(self.pitch);
                deck.clock = Clock::default();
                deck.samples_per_sec =
                    source.sample_rate().get() as f64 * source.channels().get() as f64;
                deck.sink.append(Respan::new(Box::new(Stretch::new(
                    source,
                    deck.clock.clone(),
                    deck.samples_per_sec,
                ))));
                deck.track_id = Some(track_id);
                deck.duration_sec = duration;
                deck.health = health;

                if !standby {
                    self.playing = false;
                }
                let _ = reply.send(Ok(duration));
            }
            Command::Play(reply) => {
                // Paused when its stream died: handed back as an early end, which reloads it.
                if self.decks[self.active].track_id.is_none() {
                    if let Some(track_id) = self.lost_track.take() {
                        let _ = self.app.emit("native-audio-ended", EndedEvent { track_id });
                        let _ = reply.send(Ok(()));
                        return false;
                    }
                }
                /*
                 * A crossfade already started this deck and owns its volume. The player calls
                 * `play` right after a transition to take the claim, and writing full volume
                 * here would jump the ramp to its end for the rest of the fade window.
                 */
                let volume = self.fade.is_none().then(|| self.output_volume());
                let deck = &mut self.decks[self.active];
                if deck.track_id.is_none() {
                    let _ = reply.send(Err("no track is loaded".to_string()));
                    return false;
                }
                if let Some(volume) = volume {
                    deck.sink.set_volume(volume);
                }
                deck.sink.play();
                self.playing = true;
                let _ = reply.send(Ok(()));
            }
            Command::Pause => {
                self.decks[self.active].sink.pause();
                self.playing = false;
            }
            Command::Stop => {
                self.cancel_fade();
                self.queued = None;
                for deck in &mut self.decks {
                    deck.clear();
                }
                self.playing = false;
            }
            Command::Seek { seconds, reply } => {
                let result = if !seconds.is_finite() {
                    Err("seek position is not finite".to_string())
                } else {
                    // The speed and stretch adapters each scale it back up on the way down (`pitch * (speed / pitch) = speed`).
                    let target = Duration::from_secs_f64(seconds.max(0.0) / self.speed as f64);
                    self.decks[self.active].sink.try_seek(target).map_err(|error| {
                        eprintln!("[internal][tauri][warn] native audio seek failed: {error}");
                        error.to_string()
                    })
                };
                let _ = reply.send(result);
            }
            Command::Volume { volume, muted } => {
                self.volume = volume.clamp(0.0, 1.0);
                self.muted = muted;
                // A fade owns both volumes until it finishes; writing here would jump the ramp.
                if self.fade.is_none() {
                    self.decks[self.active].sink.set_volume(self.output_volume());
                }
            }
            Command::Rate { speed, pitch } => {
                let (clamped_speed, clamped_pitch, tempo) = rate_components(speed, pitch);
                self.speed = clamped_speed;
                self.pitch = clamped_pitch;
                TEMPO.store(tempo.to_bits(), Ordering::Relaxed);
                for deck in &self.decks {
                    deck.sink.set_speed(self.pitch);
                }
            }
            Command::Transition { track_id, fade_ms, reply } => {
                self.queued = None;
                // `advance_gapless` already made the swap this asks for.
                let active = self.decks[self.active].track_id.as_deref();
                if self.playing && active == Some(track_id.as_str()) {
                    let _ = reply.send(true);
                    return false;
                }
                let standby = self.standby();
                if self.decks[standby].track_id.as_deref() != Some(track_id.as_str()) {
                    let _ = reply.send(false);
                    return false;
                }
                /*
                 * Checked again here, not only in `HasStandby`.
                 *
                 * The download can fail in the gap between the caller asking and the caller
                 * swapping, and this is the last point where refusing is free — past it the
                 * outgoing deck has been cleared and there is nothing to fall back to.
                 */
                if !self.decks[standby].is_healthy() {
                    eprintln!(
                        "[internal][tauri][warn] native_audio transition refused, download failed track_id={}",
                        track_id
                    );
                    self.decks[standby].clear();
                    let _ = reply.send(false);
                    return false;
                }

                self.cancel_fade();
                let target = self.output_volume();
                self.decks[standby]
                    .sink
                    .set_volume(if fade_ms > 0 { 0.0 } else { target });
                self.decks[standby].sink.set_speed(self.pitch);
                self.decks[standby].sink.play();

                let outgoing = self.active;
                self.active = standby;
                self.playing = true;

                if fade_ms > 0 {
                    self.fade = Some(Fade {
                        started_at: Instant::now(),
                        duration: Duration::from_millis(fade_ms),
                        outgoing,
                    });
                } else {
                    self.decks[outgoing].clear();
                }
                let _ = reply.send(true);
            }
            Command::HasStandby { track_id, reply } => {
                let standby = self.standby();
                let matched = self.decks[standby].track_id.as_deref() == Some(track_id.as_str());
                /*
                 * A preloaded deck whose download died is worse than no preload at all: the
                 * caller would skip stream resolution, hand over gaplessly, and play the few
                 * seconds that did arrive. Reporting it as absent sends the caller down the
                 * normal load path, which resolves a fresh URL.
                 */
                if matched && !self.decks[standby].is_healthy() {
                    eprintln!(
                        "[internal][tauri][warn] native_audio standby discarded, download failed track_id={}",
                        track_id
                    );
                    self.decks[standby].clear();
                    let _ = reply.send(false);
                    return false;
                }
                let _ = reply.send(matched);
            }
            Command::DropStandby => {
                let standby = self.standby();
                self.decks[standby].clear();
            }
            Command::DropActive => {
                // A fade reads the active deck's volume every tick; cancel it first, or the
                // next tick would ramp a deck that was just cleared.
                self.cancel_fade();
                self.queued = None;
                self.decks[self.active].clear();
                self.playing = false;
            }
            Command::QueueNext(track_id) => self.queued = track_id,
            Command::SetOutputDevice { id, reply } => {
                let _ = reply.send(self.reopen(id));
            }
            Command::StreamFailed(generation) => {
                if generation != self.generation || self.stream.is_none() {
                    return false;
                }
                // Dropping it is what ends cpal's loop on the dead device.
                self.stream = None;
                self.fade = None;
                if self.opened_at.elapsed() < STREAM_RETRY_WINDOW {
                    self.reopen_after = Some(Instant::now() + STREAM_RETRY_WINDOW);
                }
                let lost = self.decks[self.active].track_id.clone();
                for deck in &mut self.decks {
                    deck.clear();
                }
                match lost {
                    // An early end is what the player already reloads from, at the same position.
                    Some(track_id) if self.playing => {
                        let _ = self.app.emit("native-audio-ended", EndedEvent { track_id });
                    }
                    lost => self.lost_track = lost,
                }
                self.playing = false;
            }
        }
        false
    }

    /// Reopens the output on `id`. Both decks go with the old stream; the caller reloads.
    fn reopen(&mut self, id: Option<String>) -> Result<(), String> {
        let generation = self.generation + 1;
        let (stream, decks) = open_output(id.as_deref(), self.commands.clone(), generation)?;
        // A fade on the old decks is stale — dropped rather than settled through `cancel_fade`,
        // which would write a volume to a deck this is about to discard anyway.
        self.fade = None;
        self.queued = None;
        self.stream = Some(stream);
        self.decks = decks;
        self.device_id = id;
        self.generation = generation;
        self.opened_at = Instant::now();
        self.lost_track = None;
        self.active = 0;
        self.playing = false;
        Ok(())
    }

    fn cancel_fade(&mut self) {
        if self.fade.take().is_some() {
            let volume = self.output_volume();
            self.decks[self.active].sink.set_volume(volume);
        }
    }

    /// Moves an in-progress crossfade one step, and finishes it when the window closes.
    fn advance_fade(&mut self) {
        let Some(fade) = &self.fade else { return };
        let progress = (fade.started_at.elapsed().as_secs_f32()
            / fade.duration.as_secs_f32().max(f32::EPSILON))
        .clamp(0.0, 1.0);
        let outgoing = fade.outgoing;
        let target = self.output_volume();

        /*
         * Equal-power rather than linear. Two linear ramps crossing at half volume sum to an
         * audible dip in the middle, because loudness is not proportional to amplitude; the
         * sine/cosine pair holds perceived level constant across the transition.
         */
        self.decks[outgoing]
            .sink
            .set_volume(target * (progress * std::f32::consts::FRAC_PI_2).cos());
        self.decks[self.active]
            .sink
            .set_volume(target * (progress * std::f32::consts::FRAC_PI_2).sin());

        if progress >= 1.0 {
            self.fade = None;
            self.decks[outgoing].clear();
            self.decks[self.active].sink.set_volume(target);
        }
    }

    /**
     * Starts the queued standby the moment the active deck runs dry.
     *
     * Waiting for the tick and then the frontend's `transition` left a pause of up to half a
     * second between gapless tracks (#178). This polls every `GAPLESS_POLL` while armed instead.
     *
     * ponytail: up to ~10 ms of silence (the poll, then the player's 5 ms control update). Append
     * the next source to the active player's queue if sample-accurate gapless ever matters.
     */
    fn advance_gapless(&mut self) {
        let standby = self.standby();
        if self.queued.is_none()
            || !self.playing
            || self.fade.is_some()
            || !self.decks[self.active].sink.empty()
        {
            return;
        }
        let queued = self.queued.take();
        if self.decks[standby].track_id != queued || !self.decks[standby].is_healthy() {
            return;
        }
        let Some(track_id) = self.decks[self.active].track_id.clone() else { return };
        self.decks[self.active].clear();
        self.decks[standby].sink.set_volume(self.output_volume());
        self.decks[standby].sink.play();
        self.active = standby;
        let _ = self.app.emit("native-audio-ended", EndedEvent { track_id });
    }

    fn tick(&mut self) {
        let index = self.active;
        let Some(track_id) = self.decks[index].track_id.clone() else { return };

        /*
         * An empty sink means the decoder ran out, which is the only end-of-track signal there
         * is. Suppressed mid-fade: the outgoing deck emptying there is the transition working,
         * not the new track finishing.
         */
        if self.playing && self.fade.is_none() && self.decks[index].sink.empty() {
            self.decks[index].clear();
            self.playing = false;
            let _ = self.app.emit("native-audio-ended", EndedEvent { track_id });
            return;
        }

        if !self.playing {
            return;
        }
        let _ = self.app.emit(
            "native-audio-position",
            PositionEvent {
                track_id,
                position_sec: self.decks[index].position_sec(),
                duration_sec: self.decks[index].duration_sec,
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_failure_is_reported_once_and_underruns_never() {
        let (tx, rx) = mpsc::channel();
        let mut report = stream_failure_reporter(tx, 7);
        let pollerr = || {
            StreamError::with_message(ErrorKind::BackendError, "`alsa::poll()` returned POLLERR")
        };

        report(StreamError::from(ErrorKind::Xrun));
        assert!(rx.try_recv().is_err(), "an underrun is recovered by cpal, not by reopening");

        for _ in 0..1000 {
            report(pollerr());
        }
        assert!(matches!(rx.try_recv(), Ok(Command::StreamFailed(7))));
        assert!(rx.try_recv().is_err(), "cpal repeats POLLERR in a loop; only the first counts");
    }

    /// A constant 48 kHz mono tone that reports no span length, as Opus does.
    struct Unspanned(usize);

    impl Iterator for Unspanned {
        type Item = rodio::Sample;
        fn next(&mut self) -> Option<Self::Item> {
            self.0 = self.0.checked_sub(1)?;
            Some(0.5)
        }
    }

    impl Source for Unspanned {
        fn current_span_len(&self) -> Option<usize> {
            None
        }
        fn channels(&self) -> rodio::ChannelCount {
            rodio::ChannelCount::new(1).unwrap()
        }
        fn sample_rate(&self) -> rodio::SampleRate {
            rodio::SampleRate::new(48_000).unwrap()
        }
        fn total_duration(&self) -> Option<Duration> {
            None
        }
    }

    /// Samples a 48 kHz mixer produces for 2 s of input with speed set to 2x after it started.
    fn mixed_at_double_speed(respan: bool) -> usize {
        let (mixer, out) = rodio::mixer::mixer(
            rodio::ChannelCount::new(1).unwrap(),
            rodio::SampleRate::new(48_000).unwrap(),
        );
        let source: BoxedSource = Box::new(Unspanned(96_000));
        let source = if respan { Box::new(Respan::new(source)) } else { source };
        // How `Player` applies `set_speed`: a 1x adapter, retuned from the mixing thread.
        mixer.add(source.speed(1.0).periodic_access(Duration::from_millis(5), |speed| {
            speed.set_factor(2.0)
        }));
        out.count()
    }

    // Serializes tests that mutate the global `TEMPO`.
    static TEST_TEMPO_GUARD: Mutex<()> = Mutex::new(());

    struct TempoGuard<'a> {
        _lock: std::sync::MutexGuard<'a, ()>,
    }

    impl<'a> TempoGuard<'a> {
        fn lock(tempo: f32) -> Self {
            // Recover from a prior test panic so one failure doesn't poison unrelated tests;
            // `Drop` resets `TEMPO` to 1.0 even while unwinding.
            let lock = TEST_TEMPO_GUARD.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            TEMPO.store(tempo.to_bits(), Ordering::Relaxed);
            Self { _lock: lock }
        }

        fn set(&self, tempo: f32) {
            TEMPO.store(tempo.to_bits(), Ordering::Relaxed);
        }
    }

    impl Drop for TempoGuard<'_> {
        fn drop(&mut self) {
            TEMPO.store(1.0f32.to_bits(), Ordering::Relaxed);
        }
    }

    /// Seekable 48 kHz stereo sine source for testing pitch, stereo alignment, seek, and EOF.
    struct StereoToneSource {
        total_frames: usize,
        frame: usize,
        left_hz_before: f64,
        left_hz_after: f64,
        right_hz: f64,
        split_frame: usize,
    }

    impl StereoToneSource {
        fn new(total_frames: usize, left_hz: f64, right_hz: f64) -> Self {
            Self {
                total_frames,
                frame: 0,
                left_hz_before: left_hz,
                left_hz_after: left_hz,
                right_hz,
                split_frame: total_frames,
            }
        }

        fn with_split(mut self, split_frame: usize, left_hz_after: f64) -> Self {
            self.split_frame = split_frame;
            self.left_hz_after = left_hz_after;
            self
        }

        fn collect_all(total_frames: usize, left_hz: f64, right_hz: f64) -> Vec<f32> {
            Self::new(total_frames, left_hz, right_hz).collect()
        }
    }

    impl Iterator for StereoToneSource {
        type Item = rodio::Sample;

        fn next(&mut self) -> Option<Self::Item> {
            let frame_idx = self.frame / 2;
            if frame_idx >= self.total_frames {
                return None;
            }
            let ch = self.frame % 2;
            self.frame += 1;
            let t = frame_idx as f64 / 48_000.0;
            let freq = if ch == 0 {
                if frame_idx < self.split_frame {
                    self.left_hz_before
                } else {
                    self.left_hz_after
                }
            } else {
                self.right_hz
            };
            Some((2.0 * std::f64::consts::PI * freq * t).sin() as f32 * 0.5)
        }
    }

    impl Source for StereoToneSource {
        fn current_span_len(&self) -> Option<usize> {
            None
        }
        fn channels(&self) -> rodio::ChannelCount {
            rodio::ChannelCount::new(2).unwrap()
        }
        fn sample_rate(&self) -> rodio::SampleRate {
            rodio::SampleRate::new(48_000).unwrap()
        }
        fn total_duration(&self) -> Option<Duration> {
            Some(Duration::from_secs_f64(self.total_frames as f64 / 48_000.0))
        }
        fn try_seek(&mut self, position: Duration) -> Result<(), rodio::source::SeekError> {
            let frame_idx = ((position.as_secs_f64() * 48_000.0).round() as usize).min(self.total_frames);
            self.frame = frame_idx * 2;
            Ok(())
        }
    }

    /// Computes normalized DFT power at `freq_hz` on a mono slice at 48 kHz.
    fn tone_power(samples: &[f32], freq_hz: f64) -> f64 {
        if samples.is_empty() {
            return 0.0;
        }
        let mut re = 0.0_f64;
        let mut im = 0.0_f64;
        let omega = 2.0 * std::f64::consts::PI * freq_hz / 48_000.0;
        for (i, &s) in samples.iter().enumerate() {
            let phase = omega * i as f64;
            re += s as f64 * phase.cos();
            im -= s as f64 * phase.sin();
        }
        (re * re + im * im) / (samples.len() as f64 * samples.len() as f64)
    }

    /// Averages `tone_power` over fixed-size windows so phase-randomized stretches still measure local tone energy.
    fn windowed_tone_power(samples: &[f32], freq_hz: f64, window_len: usize) -> f64 {
        let mut total = 0.0_f64;
        let mut count = 0usize;
        for chunk in samples.chunks_exact(window_len) {
            total += tone_power(chunk, freq_hz);
            count += 1;
        }
        if count == 0 {
            tone_power(samples, freq_hz)
        } else {
            total / count as f64
        }
    }

    // One test, since `TEMPO` is process-wide and tests run in parallel.
    #[test]
    fn stretch_changes_length_not_pitch_and_steps_aside_at_one() {
        let guard = TempoGuard::lock(2.0);
        let stretched = |tempo: f32| {
            let clock = Clock::default();
            guard.set(tempo);
            let stretch = Stretch::new(Box::new(Unspanned(48_000)), clock.clone(), 48_000.0);
            let rate = stretch.sample_rate().get();
            let produced = stretch.count();
            (produced, rate, clock.load(Ordering::Relaxed))
        };

        let (produced, rate, clock) = stretched(2.0);
        assert!((20_000..28_000).contains(&produced), "1 s at 2x lasts ~0.5 s: {produced}");
        assert_eq!(rate, 48_000, "the rate, and so the pitch, is untouched");
        assert_eq!(clock, 48_000, "the clock counts song time, not output");

        let (produced, _, clock) = stretched(1.0);
        assert_eq!(produced, 48_000, "at 1x every sample passes straight through");
        assert_eq!(clock, 48_000);
    }

    #[test]
    fn stretch_clock_tracks_consumed_output_mid_playback() {
        let _guard = TempoGuard::lock(1.06);
        let clock = Clock::default();

        let total_frames = 48_000 * 2;
        let mut stretch = Stretch::new(
            Box::new(Unspanned(total_frames)),
            clock.clone(),
            48_000.0,
        );

        // First output sample must not jump ahead by the full STFT pre-roll (~5,930 frames).
        assert!(stretch.next().is_some());
        let after_first = clock.load(Ordering::Relaxed);
        assert!(
            after_first <= 8,
            "clock must track heard output rather than read-ahead: got {after_first}"
        );

        // Midway through stretched output (~1 s of 2 s track), clock should be near ~1 s.
        let half_out = ((total_frames as f64 / 1.06) * 0.5) as usize;
        for _ in 1..half_out {
            assert!(stretch.next().is_some());
        }
        let mid_clock = clock.load(Ordering::Relaxed);
        assert!(
            (46_000..50_000).contains(&mid_clock),
            "mid-playback clock should be near 48,000 song samples, got {mid_clock}"
        );

        // Drain to EOF and confirm clock lands at the exact song end.
        let _ = stretch.by_ref().count();
        assert_eq!(clock.load(Ordering::Relaxed), total_frames as u64);
    }

    #[test]
    fn stretch_unity_passes_stereo_samples_through_unchanged() {
        let _guard = TempoGuard::lock(1.0);
        let total_frames = 48_000;
        let expected = StereoToneSource::collect_all(total_frames, 440.0, 880.0);
        let clock = Clock::default();
        let stretch = Stretch::new(
            Box::new(StereoToneSource::new(total_frames, 440.0, 880.0)),
            clock.clone(),
            96_000.0,
        );
        let actual: Vec<f32> = stretch.collect();
        assert_eq!(actual, expected);
        assert_eq!(clock.load(Ordering::Relaxed), (total_frames * 2) as u64);
    }

    #[test]
    fn stretch_beatmatch_six_percent_preserves_tempo_ratio_and_pitch() {
        let _guard = TempoGuard::lock(1.0);
        let total_frames = 48_000 * 3;
        for tempo in [0.94_f32, 1.06_f32] {
            _guard.set(tempo);
            let clock = Clock::default();
            let stretch = Stretch::new(
                Box::new(StereoToneSource::new(total_frames, 440.0, 880.0)),
                clock.clone(),
                96_000.0,
            );
            let out: Vec<f32> = stretch.collect();
            assert_eq!(out.len() % 2, 0, "output must end on a complete stereo frame");

            let out_frames = out.len() / 2;
            let expected_frames = total_frames as f64 / tempo as f64;
            let rel_err = (out_frames as f64 - expected_frames).abs() / expected_frames;
            assert!(
                rel_err < 0.01,
                "tempo {tempo}: expected ~{expected_frames:.0} frames, got {out_frames}"
            );
            assert_eq!(clock.load(Ordering::Relaxed), (total_frames * 2) as u64);

            // Check steady-state middle second: fundamental stays 440 Hz, not 440 * tempo.
            let left_mid: Vec<f32> = out
                .iter()
                .step_by(2)
                .skip(out_frames / 3)
                .take(48_000)
                .copied()
                .collect();
            let p_orig = tone_power(&left_mid, 440.0);
            let p_shifted = tone_power(&left_mid, 440.0 * tempo as f64);
            assert!(
                p_orig > p_shifted * 10.0,
                "tempo {tempo}: pitch should stay at 440 Hz (orig={p_orig:.5}, shifted={p_shifted:.5})"
            );
        }
    }

    #[test]
    fn stretch_preserves_stereo_alignment_across_tempo_changes() {
        let guard = TempoGuard::lock(1.0);
        let total_frames = 48_000 * 4;
        let clock = Clock::default();
        let mut stretch = Stretch::new(
            Box::new(StereoToneSource::new(total_frames, 440.0, 880.0)),
            clock.clone(),
            96_000.0,
        );

        let mut all_out = Vec::new();
        for (idx, tempo) in [1.0_f32, 1.06, 0.94, 1.0].into_iter().enumerate() {
            guard.set(tempo);
            let take_samples = if idx < 3 { 48_000 * 2 } else { usize::MAX };
            let mut seg = Vec::new();
            for _ in 0..take_samples {
                let Some(s) = stretch.next() else { break };
                seg.push(s);
            }
            // Trim last incomplete pair only for slice inspection; `all_out` checks full pairing.
            let left: Vec<f32> = seg.iter().step_by(2).skip(8_000).take(24_000).copied().collect();
            let right: Vec<f32> = seg.iter().skip(1).step_by(2).skip(8_000).take(24_000).copied().collect();
            assert!(
                tone_power(&left, 440.0) > tone_power(&left, 880.0) * 10.0,
                "segment {idx} (tempo {tempo}): left channel must stay 440 Hz"
            );
            assert!(
                tone_power(&right, 880.0) > tone_power(&right, 440.0) * 10.0,
                "segment {idx} (tempo {tempo}): right channel must stay 880 Hz"
            );
            all_out.extend(seg);
        }

        assert_eq!(all_out.len() % 2, 0, "dynamic tempo switches must stay frame-aligned");
        assert_eq!(clock.load(Ordering::Relaxed), (total_frames * 2) as u64);
    }

    #[test]
    fn stretch_seek_resets_clock_primes_preroll_and_handles_short_tail() {
        let _guard = TempoGuard::lock(1.06);
        let total_frames = 48_000 * 4;
        let clock = Clock::default();
        // First 2 s = 330 Hz on L, last 2 s = 660 Hz on L.
        let mut stretch = Stretch::new(
            Box::new(StereoToneSource::new(total_frames, 330.0, 880.0).with_split(48_000 * 2, 660.0)),
            clock.clone(),
            96_000.0,
        );

        // Play ~0.5 s in the 330 Hz region.
        for _ in 0..48_000 {
            assert!(stretch.next().is_some());
        }
        // Seek to song time 2.5 s (passed in stretched time: 2.5 / 1.06).
        let target_song_sec = 2.5_f64;
        stretch
            .try_seek(Duration::from_secs_f64(target_song_sec / 1.06))
            .expect("seek succeeds");
        let after_seek_clock = clock.load(Ordering::Relaxed);
        let expected_clock = (target_song_sec * 96_000.0).round() as u64;
        assert!(
            after_seek_clock.abs_diff(expected_clock) <= 4,
            "clock must jump to target song time ({expected_clock}), got {after_seek_clock}"
        );

        // Immediate post-seek output (first 0.5 s) should already be 660 Hz, not stale 330 Hz or silence.
        let post_seek: Vec<f32> = stretch.by_ref().take(48_000).collect();
        let left_post: Vec<f32> = post_seek.iter().step_by(2).copied().collect();
        let p_660 = tone_power(&left_post, 660.0);
        let p_330 = tone_power(&left_post, 330.0);
        assert!(
            p_660 > 0.01 && p_660 > p_330 * 10.0,
            "post-seek audio must start cleanly on 660 Hz (p660={p_660:.5}, p330={p_330:.5})"
        );

        // Near-EOF seek (50 ms left, shorter than output_seek_length) must also flush and end cleanly.
        stretch
            .try_seek(Duration::from_secs_f64(3.95 / 1.06))
            .expect("near-EOF seek succeeds");
        let tail: Vec<f32> = stretch.by_ref().collect();
        assert!(!tail.is_empty());
        assert_eq!(tail.len() % 2, 0);
        assert!(stretch.next().is_none());
        assert_eq!(clock.load(Ordering::Relaxed), (total_frames * 2) as u64);
    }

    #[test]
    fn stretch_handles_eof_and_zero_length_cleanly() {
        let _guard = TempoGuard::lock(0.94);

        let empty_clock = Clock::default();
        let mut empty = Stretch::new(
            Box::new(StereoToneSource::new(0, 440.0, 880.0)),
            empty_clock.clone(),
            96_000.0,
        );
        assert!(empty.next().is_none());
        assert!(empty.next().is_none());
        assert_eq!(empty_clock.load(Ordering::Relaxed), 0);

        // Shorter than `output_seek_length` (~2,400 frames = 50 ms at 48 kHz).
        let short_frames = 2_400;
        let short_clock = Clock::default();
        let mut short = Stretch::new(
            Box::new(StereoToneSource::new(short_frames, 440.0, 880.0)),
            short_clock.clone(),
            96_000.0,
        );
        let out: Vec<f32> = short.by_ref().collect();
        assert_eq!(out.len() % 2, 0);
        assert!(out.iter().any(|sample| sample.abs() > 0.05));
        assert!(short.next().is_none());
        assert_eq!(short_clock.load(Ordering::Relaxed), (short_frames * 2) as u64);
    }

    #[test]
    #[ignore = "diagnostic latency/CPU benchmark; run manually with --release -- --ignored --nocapture"]
    fn stretch_diagnostic_cost_and_latency() {
        let guard = TempoGuard::lock(1.06);
        let mut probe = AudioStretch::<f32>::new();
        probe.preset_default(2, 48_000.0, false);
        let input_latency = probe.input_latency();
        let output_latency = probe.output_latency();
        let total_latency_ms =
            (input_latency + output_latency + STRETCH_CHUNK_FRAMES) as f64 / 48.0;
        eprintln!(
            "audio-stretch config @ 48 kHz stereo: chunk={STRETCH_CHUNK_FRAMES} frames, \
             input_latency={input_latency} frames, output_latency={output_latency} frames, \
             total_buffer_latency={total_latency_ms:.1} ms"
        );

        let total_frames = 48_000 * 10;
        for tempo in [1.06_f32, 0.94_f32] {
            guard.set(tempo);
            let clock = Clock::default();
            let stretch = Stretch::new(
                Box::new(StereoToneSource::new(total_frames, 440.0, 880.0)),
                clock,
                96_000.0,
            );
            let started = Instant::now();
            let samples = stretch.count();
            let elapsed = started.elapsed();
            let audio_sec = total_frames as f64 / 48_000.0;
            let realtime_x = audio_sec / elapsed.as_secs_f64().max(1e-9);
            eprintln!(
                "tempo={tempo:.2}: {samples} samples in {:.2} ms ({realtime_x:.1}x realtime)",
                elapsed.as_secs_f64() * 1_000.0
            );
        }
    }

    #[test]
    fn a_speed_change_reaches_a_source_with_no_spans() {
        assert_eq!(mixed_at_double_speed(false), 96_000, "the unfixed path ignores the speed");
        let mixed = mixed_at_double_speed(true);
        // 1x until the first span ends, 2x after.
        assert!((48_000..52_000).contains(&mixed), "expected about 1 s of output, got {mixed}");
    }

    #[test]
    fn extreme_low_speed_high_pitch_seek_lands_on_exact_song_time() {
        let (speed, pitch, tempo) = rate_components(0.25, 2.0);
        assert_eq!(speed, 0.25);
        assert_eq!(pitch, 2.0);
        assert_eq!(tempo, 0.125);

        let _guard = TempoGuard::lock(tempo);
        let total_frames = 48_000 * 4;
        let clock = Clock::default();
        let stretch = Stretch::new(
            Box::new(StereoToneSource::new(total_frames, 330.0, 880.0).with_split(48_000 * 2, 660.0)),
            clock.clone(),
            96_000.0,
        );
        let mut speed_wrapped = stretch.speed(pitch);

        let target_song_sec = 2.5_f64;
        let player_target = Duration::from_secs_f64(target_song_sec / speed as f64);
        speed_wrapped.try_seek(player_target).expect("seek through Speed + Stretch succeeds");

        let after_seek_clock = clock.load(Ordering::Relaxed);
        let expected_clock = (target_song_sec * 96_000.0).round() as u64;
        assert!(
            after_seek_clock.abs_diff(expected_clock) <= 4,
            "clock must land on {expected_clock}, got {after_seek_clock}",
        );

        // `Speed(2.0)` keeps raw sample values in `Iterator::next` and doubles `sample_rate()`,
        // so `speed_wrapped` still yields 660 Hz samples (with randomized phase across STFT hops
        // beyond 2x stretch) and zero 330 Hz samples. Measure short-window power (~43 ms) so
        // cross-hop phase randomization does not cancel a 0.5 s coherent DFT.
        assert_eq!(speed_wrapped.sample_rate().get(), 96_000);
        let post_seek: Vec<f32> = speed_wrapped.take(48_000).collect();
        let left_post: Vec<f32> = post_seek.iter().step_by(2).copied().collect();
        let p_660 = windowed_tone_power(&left_post, 660.0, 2_048);
        let p_330 = windowed_tone_power(&left_post, 330.0, 2_048);
        assert!(
            p_660 > 0.002 && p_660 > p_330 * 10.0,
            "post-seek audio at 0.125x tempo must play 660 Hz region (p660={p_660:.5}, p330={p_330:.5})",
        );
    }
}
