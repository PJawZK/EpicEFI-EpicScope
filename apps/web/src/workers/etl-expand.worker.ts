import { expandEtlFile, type EtlWorkerResult } from '../adapters/etl-file-payload';

const worker = globalThis as unknown as {
  onmessage: ((event: MessageEvent<File>) => void) | null;
  postMessage(message: EtlWorkerResult): void;
};
worker.onmessage = async ({data}) => {
  try {
    worker.postMessage({type: 'expanded', result: await expandEtlFile(data)});
  } catch (error) {
    worker.postMessage({type: 'invalid', message: error instanceof Error ? error.message : String(error)});
  }
};
