// The test-only JSX runtime (design D2, plan entry E4). The extended test loader
// (test/loader.mjs) transpiles .tsx sources with typescript's react-jsx emit,
// which imports "@opentui/solid/jsx-runtime"; the loader redirects that
// specifier here so `node --test` runs the JSX wiring headlessly. Each call
// returns a plain { type, props } descriptor - deterministic, no renderer, no
// recording, no opentui dependency at test time - so the wiring test walks
// plain trees. Production resolves the real runtime, whose jsx() is a thin
// createComponent/createElement wrapper (findings A1).
export function jsx(type, props) {
  return { type, props: props ?? {} }
}

export const jsxs = jsx

export const Fragment = "opentui-fragment"
