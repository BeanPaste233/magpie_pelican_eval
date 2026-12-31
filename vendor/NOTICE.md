# Offline scoring components

- Dubias © 2026 xqy2006, MIT. [Upstream](https://github.com/Ikaleio/dubias/tree/567fb2bf8c381a30f5871a7311babc1530cb7492) via the [vm2api scoring snapshot](https://github.com/dofastted/vm2api/tree/d6952fce5d150333deb718f2fdd237af365e1064/web/vendor/dubias). See [license](dubias/LICENSE). The shared challenge generator, parser, detector, positional and reranking modules use the pinned source with TypeScript stripped and local ESM extensions added. The compressed detector and model index retain the 89-model order. No network client is included.
- The three numeric-only test replies come from the separate [Dubias holdout set](https://github.com/Ikaleio/dubias/tree/85ff109fc7f774f47adafd46eeecab058eaf43d7/holdout), MIT, same copyright as above. They are excluded from the shipped bank and tarball.

The voice clip is locally synthesized Mandarin speech. The independent audio and candy checks follow the method described by [vm2api](https://github.com/dofastted/vm2api/tree/d6952fce5d150333deb718f2fdd237af365e1064/crates/control-plane/vm2-monitors/src/openai_degraded). The plugin uses its own wording, audio, transport and verdict logic.
