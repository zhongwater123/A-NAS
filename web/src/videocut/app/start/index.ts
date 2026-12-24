// The start page's ViewModel (docs/specs/videocut-web-layers.md, step 6),
// the one entry screens/start/ takes app/ from, besides app/shell. What a
// single card or button of the page keeps for itself is a hook of its own.
export { useRename } from "../shell/works";
export { useExample } from "./example";
export { StartScreen, type StartViewModel, useStartScreen } from "./screen";
