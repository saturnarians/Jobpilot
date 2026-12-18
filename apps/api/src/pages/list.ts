/** Markup shared by the dashboard pages: page header, loading and failure states, and the searchable list. */
import { escapeHtml } from './layout.ts';

/** Title, one line of help, then the skeleton, the failure message and the content. app.client.ts start() switches between them. */
export function frame(title: string, intro: string, content: string, skeleton: 'list' | 'cards' = 'list'): string {
  return `<header class="page-head"><h1>${title}</h1><p id="intro" class="muted">${intro}</p></header>
<div id="loading" role="status"><span class="visually-hidden">Loading…</span><div class="skeleton skeleton-${skeleton}" aria-hidden="true">${'<i></i>'.repeat(4)}</div></div>
<div id="failed" class="panel" role="alert" hidden></div>
<div id="content-body" hidden>${content}</div>`;
}

/** Tabs between the pages of one area. */
export function subnav(label: string, tabs: ReadonlyArray<readonly [href: string, text: string]>, current: string): string {
  return `<nav class="subnav" aria-label="${escapeHtml(label)}">${tabs.map(([href, text]) => `<a href="${href}"${href === current ? ' aria-current="page"' : ''}>${escapeHtml(text)}</a>`).join('')}</nav>`;
}

interface ListMarkup {
  searchLabel: string;
  filterLabel: string;
  /** [value, text] pairs. The first one is the default and is what "Clear" goes back to. */
  filters: ReadonlyArray<readonly [string, string]>;
  /** Column headings; `numeric` ones line up on the right with their numbers. */
  columns: ReadonlyArray<string | { numeric: string } | { hiddenLabel: string }>;
  caption: string;
  /** Shown when there is nothing at all yet: what to do first. Trusted HTML. */
  first: string;
  /** Extra controls between the filters and the table. Trusted HTML. */
  tools?: string;
}

export function tableHead(columns: ListMarkup['columns']): string {
  return `<thead role="rowgroup"><tr role="row">${columns.map((column) => typeof column === 'string' ? `<th scope="col" role="columnheader">${escapeHtml(column)}</th>`
    : 'numeric' in column ? `<th scope="col" role="columnheader" class="numeric">${escapeHtml(column.numeric)}</th>`
      : `<th scope="col" role="columnheader"><span class="visually-hidden">${escapeHtml(column.hiddenLabel)}</span></th>`).join('')}</tr></thead>`;
}

export function listMarkup(list: ListMarkup): string {
  return `<section class="list" aria-labelledby="list-top"><h2 id="list-top" class="visually-hidden" tabindex="-1">${escapeHtml(list.caption)}</h2>
<div id="list-controls"><div class="list-filters" role="search"><div><label for="list-search">${escapeHtml(list.searchLabel)}</label><input id="list-search" type="search" maxlength="100" autocomplete="off"></div>
<div><label for="list-filter">${escapeHtml(list.filterLabel)}</label><select id="list-filter">${list.filters.map(([value, text]) => `<option value="${escapeHtml(value)}">${escapeHtml(text)}</option>`).join('')}</select></div></div>
<p class="list-state"><span id="list-count" role="status"></span> <button id="list-clear" type="button" class="link" hidden>Clear filters</button></p></div>
${list.tools ?? ''}
<table id="list-table" class="cards-on-phone" role="table" hidden><caption class="visually-hidden">${escapeHtml(list.caption)}</caption>${tableHead(list.columns)}<tbody role="rowgroup"></tbody></table>
<p id="list-empty" class="empty" hidden>Nothing matches these filters.</p>
<div id="list-first" class="empty" hidden>${list.first}</div>
<div id="list-pager" class="pager" hidden><button id="list-previous" type="button" class="secondary">Previous</button><button id="list-next" type="button" class="secondary">Next</button></div></section>`;
}
