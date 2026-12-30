import {prepareIdleComparisonFile} from '../../apps/web/src/pages/idle-comparison-source.ts';
import {etlFrame} from '../fixtures/etl.ts';
import {recordedTimeMlg} from '../fixtures/recorded-time-mlg.ts';

export async function runEtlRecordingChecks() {
  const checks = [];
  const check = (condition, name) => {
    if (!condition) throw new Error(name);
    checks.push(name);
  };
  const wait = async (condition, name) => {
    const deadline = performance.now() + 15000;
    while (!condition()) {
      if (performance.now() > deadline) throw new Error(name);
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  };
  const name = () => document.querySelector('.loaded-log strong').textContent;
  const state = () => document.querySelector('.open-log').dataset.loadState;
  const select = file => {
    const input = document.querySelector('input[accept^=".mlg"]');
    const data = new DataTransfer();
    data.items.add(file);
    input.files = data.files;
    input.dispatchEvent(new Event('change', {bubbles:true}));
  };
  const bytes = await etlFrame(recordedTimeMlg(48, i => i / 8));
  select(new File([bytes], 'etl-browser-proof.etl'));
  await wait(() => name() === 'etl-browser-proof.etl' && state() === 'success', 'ETL did not reach the native recording shell');
  check(document.querySelector('.parser-status').textContent.includes('ETL'), 'ETL shell displays the recording format');

  select(new File([bytes.subarray(0, -1)], 'etl-fractured.etl'));
  await wait(() => state() === 'issue', 'Truncated ETL did not report failure');
  check(name() === 'etl-browser-proof.etl', 'Rejected ETL replacement preserves the accepted recording');

  document.querySelector('[data-action=start]').click();
  document.querySelector('.timeline-set-a').click();
  document.querySelector('[data-action=end]').click();
  document.querySelector('.timeline-set-b').click();
  const prompt = window.prompt;
  try {
    window.prompt = () => 'Immediate unload range';
    document.querySelector('.timeline-save-range').click();
  } finally {
    window.prompt = prompt;
  }
  check([...document.querySelector('.timeline-saved-ranges').options].some(o => o.textContent === 'Immediate unload range'),
    'New ETL range was saved in the current timeline');
  document.querySelector('#app').dispatchEvent(new Event('epicscope:request-recorded-source-unload', {bubbles:true}));
  await wait(() => name() === 'No log loaded', 'ETL unload did not release the shell source');
  check(name() === 'No log loaded', 'ETL unload clears the accepted source');

  select(new File([bytes], 'etl-browser-proof.etl'));
  await wait(() => name() === 'etl-browser-proof.etl' && state() === 'success', 'ETL reopen did not complete');
  check(name() === 'etl-browser-proof.etl', 'ETL reopens through the native recording input');
  check([...document.querySelector('.timeline-saved-ranges').options].some(o => o.textContent === 'Immediate unload range'),
    'ETL range survives unload in the same event turn as Save Range');
  const mlg = new File([recordedTimeMlg(32, i => i / 4)], 'mixed-b.mlg');
  const b = await prepareIdleComparisonFile(mlg).ready;
  check(b.summary.source.format === 'MLG' && b.summary.timeRange.endMs === 7750
    && name() === 'etl-browser-proof.etl', 'Independent MLG B retains its own clock alongside ETL A');
  const etlB = await prepareIdleComparisonFile(new File([bytes], 'independent-b.etl')).ready;
  const column = await etlB.channelData.readChannelRange('mlg:0', 0, 48);
  check(etlB.summary.source.format === 'ETL' && b.summary.source.id !== etlB.summary.source.id
    && column.values[47] === 5.875, 'Independent ETL B retains its own identity and exposes selective values');
  return {checks, passed:checks.length};
}
