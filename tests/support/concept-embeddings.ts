/**
 * A stand-in embedding model for tests (docs/features/hybrid-search.md): four "meanings" (server work, pastry,
 * data, everything else). Words with the same meaning land on the same axis, so "server-side" and "backend" are
 * close and "pastry" is far, as with a real model, but exactly and without a download.
 */
const CONCEPTS: string[][] = [
  ['backend', 'server', 'server-side', 'api', 'apis', 'node.js', 'services'],
  ['pastry', 'chef', 'baking', 'bread', 'kitchen'],
  ['data', 'analyst', 'sql', 'dashboards'],
];

export function conceptVector(text: string): Float32Array {
  const vector = new Float32Array(CONCEPTS.length + 1);
  for (const word of text.toLowerCase().split(/[^a-z0-9.+-]+/).filter(Boolean)) {
    const axis = CONCEPTS.findIndex((words) => words.includes(word));
    vector[axis === -1 ? CONCEPTS.length : axis] += axis === -1 ? 0.05 : 1;
  }
  const length = Math.hypot(...vector) || 1;
  return vector.map((value) => value / length);
}
