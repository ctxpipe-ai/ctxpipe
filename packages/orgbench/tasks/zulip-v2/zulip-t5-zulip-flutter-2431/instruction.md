`package:mime` uses deprecated MIME types `x-*`.

> Sounds like we should probably add a workaround in our own code in the Flutter app, where if the stdlib tells us the MIME type is `audio/x-flac` we translate that to `audio/flac` instead.

This will become important with the upcoming audio work because the server won't accept the `x-*` variant as cause for rendering inline-audio-player content.

### Implementation

Pending the upstream issues, `package:mime`'s docs mention a way to make a custom resolver that overrides the default resolution. We should try that.

Copy-pasting Claude output from a session today (this will need investigating to confirm):

> Another package:mime mapping to handle here: the header bytes `1A 45 DF A3` resolve to `audio/weba`. Every WebM and Matroska file starts with those four bytes, so a `.webm` or `.mkv` video gets labeled as audio. `audio/weba` doesn't seem to be a standard type either. package:mime's own extension table maps `.weba` to `audio/webm`. Upstream issue, open since September 2025.
>
> A matching file extension doesn't help, because `lookupMimeType` checks the header bytes first. With package:mime 2.1.0:
>
> ```dart
> lookupMimeType('video.webm')                                         // video/webm
> lookupMimeType('video.webm', headerBytes: [0x1A, 0x45, 0xDF, 0xA3])  // audio/weba
> lookupMimeType('video.mkv', headerBytes: [0x1A, 0x45, 0xDF, 0xA3])   // audio/weba
> ```
>
> We pass header bytes in `_fileFromXFile`, which handles media picked on Android (through image_picker). So a WebM video picked there is sent to the server as `audio/weba` today. My upcoming file_picker upgrade will send file_picker picks through `_fileFromXFile` too: the attach-file button, and the media button on iOS.
>
> Whatever workaround we add for this issue should cover this case too. One option: when the header bytes give `audio/weba`, use the type from the file's extension instead.

Why does the MIME type become important for audio uploads, and what earlier change led to that?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
