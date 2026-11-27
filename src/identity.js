// The identity adapter: the one place the merge law touches your envelope's shape.
//
// The law needs five things from every frame — where the stream, the generation,
// the offset, the declared part count and (optionally) a time live. You name them
// once in an `options.identity` object of accessor functions; the law never reads
// your fields directly.
//
// `v1Envelopes` is the preset for agent-tubes' frozen v1 envelope
// (`{v, s, g, o, t, h, p}`), and is the default when no identity is given — the
// family repo carries the law as the lake runs it, so the lake's own shape is the
// shape you get for free. Any other producer names its own accessors instead.

// v1Envelopes: the agent-tubes frozen v1 envelope preset.
export const v1Envelopes = {
  stream: (frame) => frame.s,
  generation: (frame) => frame.g,
  offset: (frame) => frame.o,
  parts: (frame) => frame.p,
  time: (frame) => frame.t,
};

// identityOf resolves one frame's identity through the options. Unknown options
// fail here, loudly, rather than silently reading undefined fields later.
export function identityOf(frame, options) {
  const o = (options && options.identity) || v1Envelopes;
  if (o !== v1Envelopes) {
    for (const name of ["stream", "generation", "offset", "parts"]) {
      if (typeof o[name] !== "function") {
        throw new TypeError(`merge-law: options.identity.${name} must be a function(frame)`);
      }
    }
  }
  return {
    stream: String(o.stream(frame)),
    generation: o.generation(frame),
    offset: o.offset(frame),
    parts: o.parts(frame),
    time: o.time ? o.time(frame) : 0,
  };
}

// rawOf resolves the frame's raw bytes through the options. Default: the frame IS
// the raw carrier (field `raw`).
export function rawOf(frame, options) {
  if (options && options.raw) return options.raw(frame);
  return frame.raw;
}
