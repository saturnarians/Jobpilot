/** Applications page (/applications): every application, where it stands, and "I applied". */
import { clientScript, page } from './layout.ts';
import { frame, listMarkup } from './list.ts';

const script = clientScript('app.client.ts') + clientScript('applications.client.ts');

export function renderApplicationsPage(): { html: string; nonce: string } {
  return page(frame('Applications', 'Press “I applied” once you have sent one yourself. Forms JobPilot submitted for you are under <a href="/form-fills">Form fills</a>.', listMarkup({
    caption: 'Your applications', searchLabel: 'Search role or company', filterLabel: 'Status',
    filters: [['all', 'All'], ['progress', 'In progress'], ['needs', 'Needs you'], ['submitted', 'Submitted'], ['stopped', 'Stopped']],
    columns: ['Role', 'Company', 'Status', 'Started', 'Updated', { hiddenLabel: 'Record' }],
    first: 'No applications yet. <a href="/launch">Analyse a job</a> or <a href="/queue">open your queue</a> to start one.',
    tools: '<p id="applied-note" role="status" class="muted"></p>',
  })), script, 'Applications', '/applications');
}
