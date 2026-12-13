// Fresh inputs per execution. Drivers and fault injections may retain or mutate them.
export function adversarialDocument() {
  return {
    equals: 2,
    set: { constructor: "data", toString: 42 },
    nested: [1, "1", false, "false", null, "é", "e\u0301"],
  };
}

export function adversarialBytes() {
  // Adjacent bytes expose encoding the backing buffer instead of this view.
  return new Uint8Array([99, 0, 1, 127, 255, 99]).subarray(1, 5);
}
