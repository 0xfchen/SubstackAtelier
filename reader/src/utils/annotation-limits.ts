/** Shared validation limits for browser input and the annotations API. */
export const ANNOTATION_LIMITS = {
  id: 128,
  text: 50_000,
  context: 256,
  note: 20_000,
} as const;
