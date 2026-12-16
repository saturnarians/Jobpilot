/** Worker thread for extract-lines.ts: reads one CV file and posts its lines back. Started with memory limits. */
import { parentPort } from 'node:worker_threads';
import { docxLines, pdfLines } from './extract-core.ts';

parentPort?.once('message', async (message: { kind: 'pdf' | 'docx'; bytes: Uint8Array }) => {
  try {
    const lines = message.kind === 'pdf' ? await pdfLines(message.bytes) : await docxLines(message.bytes);
    parentPort?.postMessage({ lines });
  } catch (error) {
    // Only the error type: a library's message can quote file content.
    parentPort?.postMessage({ error: error instanceof Error ? error.name : 'Error' });
  }
});
