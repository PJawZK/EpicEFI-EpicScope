import { expandEtlFile, type EtlWorkerResult } from '../adapters/etl-file-payload';

const worker = globalThis as unknown as {
  onmessage: ((event: MessageEvent<{type:'expand'; file:File} | {type:'cancel'}>) => void) | null;
  postMessage(message: EtlWorkerResult): void;
};
const controller = new AbortController();
worker.onmessage = async ({data}) => {
  if (data.type === 'cancel') {
    controller.abort();
    return;
  }
  try {
    worker.postMessage({type: 'expanded', result: await expandEtlFile(data.file, controller.signal)});
  } catch (error) {
    worker.postMessage({type: 'invalid', message: error instanceof Error ? error.message : String(error)});
  }
};
