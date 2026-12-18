/** Form fills page (/form-fills): usage this month, recent fills, and how accurate they were. */
import { clientScript, page } from './layout.ts';
import { frame, listMarkup, tableHead } from './list.ts';

const script = clientScript('app.client.ts') + clientScript('form-fills.client.ts');

export function renderFormFillsPage(): { html: string; nonce: string } {
  return page(frame('Form fills', 'The latest fill for each job, newest first, up to 100.', `<p id="usage" class="usage"></p>
${listMarkup({
    caption: 'Recent form fills', searchLabel: 'Search site', filterLabel: 'Result',
    filters: [['all', 'All'], ['needs', 'Needs you'], ['running', 'In progress'], ['submitted', 'Submitted'], ['failed', 'Failed']],
    columns: ['Site', 'Result', 'Updated', { hiddenLabel: 'Open' }],
    first: 'No forms filled yet. Open a job in <a href="/queue">your queue</a> to fill its form.',
  })}
<section id="accuracy" hidden aria-labelledby="accuracy-title"><h2 id="accuracy-title">Form-fill accuracy, last 30 days</h2><p id="accuracy-summary"></p>
<details><summary>By site</summary><table id="accuracy-table" class="cards-on-phone" role="table"><caption class="visually-hidden">Accuracy by site</caption>${tableHead(['Site', { numeric: 'Forms' }, { numeric: 'Filled by JobPilot' }, { numeric: 'Correct (reviewed)' }, { numeric: 'Left for you' }])}<tbody role="rowgroup"></tbody></table>
<p class="muted">“Filled by JobPilot” is the share of fields needing an answer that it filled and checked. “Correct” counts only forms you reviewed. Only you see these numbers; operators see totals without names or values.</p></details></section>`), script, 'Form fills', '/form-fills');
}
