/** Browser script of the Agents page (automation.ts). Only `import type` works here: nothing is bundled. */
import type { UserAgent } from '../../../../packages/agents/src/agent-service.ts';

const { byId, el, api, start, badge, messageOf } = app;

function showAgents(agents: UserAgent[]) {
  byId('agent-list').replaceChildren(...agents.map((agent) => {
    const on = agent.enabled && agent.allowed;
    const button = el('button', agent.enabled ? 'Turn off' : 'Turn on', { type: 'button', class: 'secondary', 'aria-label': `${agent.enabled ? 'Turn off' : 'Turn on'} ${agent.name}` });
    button.disabled = !agent.allowed;
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        showAgents((await api<{ data: UserAgent[] }>(`/api/v1/agents/${agent.id}`, 'PUT', { enabled: !agent.enabled })).data);
        byId('agent-note').textContent = `${agent.name} is ${agent.enabled ? 'off' : 'on'}.`;
        // The list was redrawn, so put the keyboard back where it was.
        document.querySelector<HTMLElement>(`#agent-list button[aria-label$="${CSS.escape(agent.name)}"]`)?.focus();
      } catch (error) { byId('agent-note').textContent = messageOf(error); button.disabled = false; }
    });
    return el('li', [
      el('div', [el('h3', [agent.name, ' ', badge(on ? ['On', 'ok'] : [agent.allowed ? 'Off' : 'Turned off by JobPilot', 'off'])]), el('p', agent.description),
        el('p', agent.lastRun ? `Last active ${new Date(agent.lastRun.at).toLocaleString()}: ${agent.lastRun.summary}.` : 'No activity in the last 30 days.', { class: 'muted' })]),
      button,
    ], { class: 'split' });
  }));
}

void start(async () => showAgents((await api<{ data: UserAgent[] }>('/api/v1/agents')).data));
