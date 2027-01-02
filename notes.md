# Notes

- The transcript (`Transcript.swift`) is one TextKit 1 text view, so text can be selected across messages. Cards are `NSTextBlock`s (`CardBlock`), which TextKit 2 does not draw. A text block without a content width is ignored, and the frame it draws in includes its margins.
- Each transcript item renders to pieces; streaming replaces text only from the first changed piece. Markdown has one piece per top-level block, keyed by its source.
- Expand/collapse links are strings; links from messages are URLs, and only http, https, mailto and file (shown in Finder) do anything.
- `ChatTab` owns its transcript and prompt views; SwiftUI only hosts them, so scroll position and undo survive tab switches.
- Scrolling: `TranscriptScrollView.follow` turns off on any scroll up, and on again at the bottom.
- `PI_BIN` replaces the `pi` command, e.g. with a script that fakes a session.
- `config.json` is read again before each change, because the Tauri app writes it too.
