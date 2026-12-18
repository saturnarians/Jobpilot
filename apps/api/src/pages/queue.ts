/** Queue page (/queue): matched jobs to prepare, approve or dismiss, one by one or several at once. */
import { clientScript, page } from './layout.ts';
import { frame, listMarkup } from './list.ts';

const script = clientScript('app.client.ts') + clientScript('queue.client.ts');

export function renderQueuePage(): { html: string; nonce: string } {
  return page(frame('Queue', 'Jobs that scored at or above your minimum. Nothing is submitted from here.', listMarkup({
    caption: 'Your queue', searchLabel: 'Search role or company', filterLabel: 'Status',
    filters: [['open', 'To do'], ['READY', 'Ready to review'], ['QUEUED', 'New matches'], ['PREPARING', 'Reading the page'], ['FAILED', 'Page not read'], ['APPROVED', 'Approved']],
    columns: [{ hiddenLabel: 'Select' }, 'Role', 'Company', { numeric: 'Fit' }, 'Status', { hiddenLabel: 'Open' }],
    first: 'Your queue is empty. <a href="/jobs">Save a job search</a> and JobPilot fills it with good matches.',
    tools: `<p id="capped" class="muted" hidden></p>
<div id="bulk" class="bulk"><label class="check"><input id="select-all" type="checkbox"> Select this page</label>
<div class="actions"><button id="bulk-prepare" type="button">Prepare</button><button id="bulk-approve" type="button" class="secondary">Approve</button><button id="bulk-dismiss" type="button" class="secondary">Dismiss</button></div>
<p id="bulk-note" role="status" class="muted"></p></div>`,
  })), script, 'Queue', '/queue');
}
