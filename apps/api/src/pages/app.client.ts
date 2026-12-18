/**
 * Shared by the dashboard and account pages' scripts: clientScript() puts
 * it in front of each of them. Nothing is bundled, so it is handed over as one global, `app`.
 */
type Child = Node | string;
/** One column. On phones each row becomes a card: numbers and dates keep their `label`, 'wide' columns are left out. */
interface Column<T> { label: string; cell: (row: T) => Child; kind?: 'numeric' | 'date' | 'wide' }
interface ListOptions<T> {
  columns: Array<Column<T>>;
  /** The text the search box looks in. */
  text: (row: T) => string;
  matches: (row: T, filter: string) => boolean;
  /** What the list counts: ['job', 'jobs']. */
  noun: [one: string, many: string];
  onDraw?: () => void;
}
type Level = 'ok' | 'degraded' | 'down' | 'off' | 'active';

const appHelpers = (() => {
  const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, content: Child | Child[] = '', attributes: Record<string, string> = {}): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag);
    node.append(...[content].flat());
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    return node;
  };

  const messageOf = (error: unknown) => error instanceof Error && error.message || 'That did not work. Try again.';

  /** Calls the API; a signed-out visitor goes to the sign-in page, any other failure throws a message fit to show. */
  const api = async <T>(path: string, method = 'GET', body?: unknown): Promise<T> => {
    const response = await fetch(path, body === undefined ? { method } : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      .catch(() => { throw new Error('JobPilot could not be reached. Check your connection and try again.'); });
    const result = await response.json().catch(() => ({})) as { error?: { message?: string } };
    if (response.status === 401) { location.replace('/login'); return new Promise<T>(() => {}); }
    if (!response.ok) throw new Error(result.error?.message || 'JobPilot could not load this. Try again in a moment.');
    return result as T;
  };

  /** Runs a page's first load: the skeleton until it ends, then #content, or the reason it failed with a Retry button. */
  const start = async (load: () => Promise<void>): Promise<void> => {
    const [loading, content, failed] = [byId('loading'), byId('content-body'), byId('failed')];
    loading.hidden = false; failed.hidden = true; content.hidden = true;
    try { await load(); content.hidden = false; }
    catch (error) {
      const retry = el('button', 'Try again', { type: 'button' });
      retry.addEventListener('click', () => void start(load));
      failed.replaceChildren(el('h2', 'This page did not load'), el('p', messageOf(error)), retry);
      failed.hidden = false;
    } finally { loading.hidden = true; }
  };

  /** Runs what a button does: the button is off and `note` says so until it ends, then shows the result or the reason it failed. */
  const act = async (button: HTMLButtonElement | HTMLInputElement, note: HTMLElement, working: string, work: () => Promise<string>): Promise<void> => {
    button.disabled = true;
    note.textContent = working;
    try { note.textContent = await work(); } catch (error) { note.textContent = messageOf(error); } finally { button.disabled = false; }
  };

  const badge = ([text, level]: readonly [string, Level]) => el('span', text, { class: `badge level-${level}` });
  const day = (value: string | null) => value ? new Date(value).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
  const percent = (value: number | null | undefined) => value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`;

  /** Fills a table body. The roles keep it a table for screen readers when CSS turns the rows into cards. */
  const fillTable = <T>(table: HTMLElement, columns: Array<Column<T>>, rows: T[]) => {
    table.querySelector('tbody')!.replaceChildren(...rows.map((item) => el('tr', columns.map((column) =>
      el('td', column.cell(item), { role: 'cell', 'data-label': column.label, ...(column.kind ? { class: column.kind } : {}) })), { role: 'row' })));
  };

  /**
   * The list pages' search, filter, count, empty state and paging over rows already in the browser. The markup comes
   * from listMarkup() in list.ts. Search and filter are kept in the address, so links and Back work.
   */
  const list = <T>(options: ListOptions<T>) => {
    const [search, filter, count, clear, empty, table, pager] = [byId<HTMLInputElement>('list-search'), byId<HTMLSelectElement>('list-filter'),
      byId('list-count'), byId('list-clear'), byId('list-empty'), byId('list-table'), byId('list-pager')];
    const [previous, next] = [byId<HTMLButtonElement>('list-previous'), byId<HTMLButtonElement>('list-next')];
    const size = matchMedia('(max-width: 699px)').matches ? 8 : 20;
    let rows: T[] = [];
    let page = 0;
    const address = new URLSearchParams(location.search);
    search.value = address.get('q') ?? '';
    const wanted = address.get('status');
    if (wanted && [...filter.options].some((option) => option.value === wanted)) filter.value = wanted;
    const unfiltered = () => filter.selectedIndex === 0 && !search.value.trim();

    const draw = () => {
      const query = search.value.trim().toLowerCase();
      const found = rows.filter((row) => options.matches(row, filter.value) && options.text(row).toLowerCase().includes(query));
      page = Math.min(page, Math.max(0, Math.ceil(found.length / size) - 1));
      fillTable(table, options.columns, found.slice(page * size, (page + 1) * size));
      table.hidden = found.length === 0;
      const shown = `${found.length} ${options.noun[found.length === 1 ? 0 : 1]}`;
      count.textContent = found.length > size ? `${shown}, page ${page + 1} of ${Math.ceil(found.length / size)}` : shown;
      clear.hidden = unfiltered();
      const nothing = found.length === 0 && (rows.length === 0 || unfiltered());
      byId('list-first').hidden = !nothing;
      empty.hidden = found.length > 0 || nothing;
      byId('list-controls').hidden = rows.length === 0;
      pager.hidden = found.length <= size;
      previous.disabled = page === 0;
      next.disabled = (page + 1) * size >= found.length;
      options.onDraw?.();
    };
    const changed = () => {
      page = 0;
      const params = new URLSearchParams();
      if (filter.selectedIndex > 0) params.set('status', filter.value);
      if (search.value.trim()) params.set('q', search.value.trim());
      history.replaceState(null, '', location.pathname + (params.size ? `?${params}` : ''));
      draw();
    };
    const turn = (by: number) => { page += by; draw(); byId('list-top').scrollIntoView({ block: 'start' }); byId('list-top').focus({ preventScroll: true }); };
    search.addEventListener('input', changed);
    filter.addEventListener('change', changed);
    clear.addEventListener('click', () => { search.value = ''; filter.selectedIndex = 0; changed(); search.focus(); });
    previous.addEventListener('click', () => turn(-1));
    next.addEventListener('click', () => turn(1));
    return { show: (items: T[]) => { rows = items; draw(); } };
  };

  return { byId, el, api, act, start, badge, day, percent, fillTable, list, messageOf };
})();
globalThis.app = appHelpers;

declare global {
  // eslint-disable-next-line no-var -- only `var` declares a property of globalThis
  var app: typeof appHelpers;
}
export type { Level };
