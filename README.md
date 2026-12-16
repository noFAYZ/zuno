<p align="center">
  <img width="80" src="assets/img/Logo.png" alt="Zuno" />
</p>

<h1 align="center">Zuno</h1>

<p align="center">
  A desktop YouTube Music client for Windows, macOS and Linux.
</p>

<p align="center">
  <a href="https://github.com/noFAYZ/zuno/releases/latest"><img src="https://img.shields.io/github/package-json/v/noFAYZ/zuno?style=for-the-badge&color=ff0033&label=version" alt="Version"></a>
  <a href="https://github.com/noFAYZ/zuno/releases/latest"><img src="https://img.shields.io/github/downloads/noFAYZ/zuno/total?style=for-the-badge&color=ff3d00&label=downloads" alt="Downloads"></a>
  <a href="https://github.com/noFAYZ/zuno/blob/main/LICENSE"><img src="https://img.shields.io/github/license/noFAYZ/zuno?style=for-the-badge&color=ff6900" alt="License"></a>
  <a href="https://github.com/noFAYZ/zuno/stargazers"><img src="https://img.shields.io/github/stars/noFAYZ/zuno?style=for-the-badge&color=ff9700&label=stars" alt="Stars"></a>
  <a href="https://aur.archlinux.org/packages/zuno"><img src="https://img.shields.io/aur/version/zuno?style=for-the-badge&color=ffc300&label=AUR" alt="AUR"></a>
</p>

<p align="center">
  <a href="https://github.com/noFAYZ/zuno/releases/latest">Download</a>
  ·
  <a href="https://github.com/noFAYZ/zuno/issues">Issues</a>
  ·
  <a href="https://github.com/noFAYZ/zuno/releases">Changelog</a>
</p>

> [!IMPORTANT]
> Zuno is an unofficial, independent project. It is not affiliated with, authorized by, sponsored by, or endorsed by YouTube or Google.

## Thanks to our contributors

<a href="https://github.com/noFAYZ/zuno/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=noFAYZ/zuno" />
</a>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/img/zuno-d1-1.2.PNG" />
    <source media="(prefers-color-scheme: light)" srcset="assets/img/zuno-l4-1.2.PNG" />
    <img src="assets/img/zuno-d1-1.2.PNG" alt="Zuno home view" width="900" />
  </picture>
</p>

## Download

Get the latest installer for your platform from the **[latest release](https://github.com/noFAYZ/zuno/releases/latest)**.

| Platform | Install |
|---|---|
| Windows | `.msi` or `.exe` from releases |
| macOS | `.dmg` from releases |
| Linux | `.deb`, `.rpm`, `.AppImage`, or AUR: `yay -S zuno` |

## Features

<table>
  <tr>
    <td width="33%" valign="top">
      <b>🎵 Playback</b><br />
      Tabs, gapless queue, shuffle, recommendations, mini player, media keys, tray integration
    </td>
    <td width="33%" valign="top">
      <b>📚 Library</b><br />
      Search, liked songs, offline downloads, playlists, local files, batch actions
    </td>
    <td width="33%" valign="top">
      <b>🎤 Lyrics</b><br />
      Synced lyrics, click-to-seek, timing nudge, per-line translation
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <b>🔔 Integrations</b><br />
      Discord Rich Presence, Last.fm scrobbling, signed auto-updates
    </td>
    <td width="33%" valign="top">
      <b>🎨 Look & feel</b><br />
      Light/dark themes, reduced motion, rebindable shortcuts
    </td>
    <td width="33%" valign="top">
      <b>🔒 Account</b><br />
      Google sign-in, encrypted session, multi-channel switching
    </td>
  </tr>
</table>

## Screenshots

<table>
  <tr>
    <td width="50%">Synced lyrics</td>
    <td width="50%">Artist page</td>
  </tr>
  <tr>
    <td><img src="assets/img/zuno-d-1.2.PNG" alt="Synced lyrics following the current line" /></td>
    <td><img src="assets/img/zuno-d4-1.2.PNG" alt="Artist page showing popular songs and releases" /></td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%">Queue</td>
    <td width="50%">Library</td>
  </tr>
  <tr>
    <td><img src="assets/img/zuno-d3-1.2.PNG" alt="The queue panel open beside the home view" /></td>
    <td><img src="assets/img/zuno-l5-1.2.PNG" alt="The library songs list, with explicit badges and the now-playing meter" /></td>
  </tr>
</table>

## Platform notes

Windows is the primary target. macOS and Linux are supported with the caveats below.

<details>
<summary>Linux</summary>

Zuno uses your system's WebKitGTK and GStreamer.

**No sound / YouTube player error 5 — install GStreamer codecs:**

```bash
# Debian, Ubuntu, Mint
sudo apt install gstreamer1.0-libav gstreamer1.0-plugins-base gstreamer1.0-plugins-good

# Fedora (gstreamer1-libav needs RPM Fusion)
sudo dnf install gstreamer1-libav gstreamer1-plugins-base gstreamer1-plugins-good

# Arch — installed automatically with the AUR package
sudo pacman -S gst-libav gst-plugins-base gst-plugins-good
```

Confirm they are registered:

```bash
gst-inspect-1.0 | grep -E 'avdec_aac|avdec_h264'
```

**Blank/grey window (Nvidia):**

Zuno applies `webkit2gtk-nvidia-quirk` for the common Nvidia/WebKit issues. If you still see a blank window, try:

```bash
# Wayland
__NV_DISABLE_EXPLICIT_SYNC=1 zuno

# X11 or Hyprland
WEBKIT_DISABLE_DMABUF_RENDERER=1 zuno

# Force XWayland fallback
GDK_BACKEND=x11 zuno
```

**EGL error on launch:**

```bash
LD_PRELOAD=/usr/lib/libwayland-client.so ~/Downloads/zuno*.AppImage
```

**Reporting bugs:** attach the log from **Settings → Library → Application log**, plus your desktop environment, display server and distro.

</details>

<details>
<summary>macOS</summary>

Builds are unsigned, so Gatekeeper may block the first launch. Clear the quarantine flag:

```bash
xattr -dr com.apple.quarantine /Applications/Zuno.app
```

On first sign-in, you will get a Keychain prompt. Zuno stores one encryption key there and encrypts your YouTube Music session before writing anything to disk. Choose **Always Allow** to avoid repeated prompts.

</details>

## Development

**Prerequisites:** Node.js LTS, npm, Rust/Cargo, and a C++ toolchain. On Windows you also need Edge WebView2 Runtime.

```bash
npm install
npm run tauri dev
npm run tauri build
```

See the `docs/` folder for architecture and module notes. Contributions are welcome; for larger changes, open an issue first. By contributing you agree to the [Contributor License Agreement](CLA.md).

<details>
<summary>Credits</summary>

Zuno is a fork of **[JustAnotherMusicClient](https://github.com/2latemc/JustAnotherMusicClient)** by [2latemc](https://github.com/2latemc), used under the Apache 2.0 licence.

If you want to support the original author, they accept [donations on Ko-fi](https://ko-fi.com/totally2late).

</details>

<details>
<summary>Legal</summary>

Zuno is an unofficial client. Access to YouTube and YouTube Music is governed by their own terms, policies and regional restrictions.

Zuno does not host any music, videos, artwork or metadata. Rights in third-party content remain with their respective owners.

The project is not intended to circumvent access controls, geographic restrictions, advertising, paid service requirements or content licensing, nor to enable unauthorised downloading, copying, redistribution or public performance of third-party content.

YouTube and YouTube Music are trademarks of Google LLC.

- [YouTube Terms of Service](https://www.youtube.com/static?template=terms)
- [YouTube API Services Terms of Service](https://developers.google.com/youtube/terms/api-services-terms-of-service)
- [YouTube API Services Developer Policies](https://developers.google.com/youtube/terms/developer-policies)

</details>
