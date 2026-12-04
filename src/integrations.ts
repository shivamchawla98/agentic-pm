import * as vscode from 'vscode';
import { TaskStore } from './store';
import { Provider, Task } from './schema';
import {
  ExternalItem, mapLinearIssue, mapAsanaTask, mapNotionPage, findNotionDoneField, notionDoneUpdate,
  notionDatabaseTitle, NotionDoneField,
} from './mappers';

/**
 * Integrations with Linear, Asana and Notion over their public REST/GraphQL APIs.
 * Tokens live in VS Code SecretStorage (OS keychain), never in settings or files.
 * Which team/project/database a workspace syncs with is stored per-workspace.
 */

const LABEL: Record<Provider, string> = { linear: 'Linear', asana: 'Asana', notion: 'Notion' };
const TOKEN_HELP: Record<Provider, string> = {
  linear: 'Linear → Settings → Security & access → Personal API keys',
  asana: 'Asana → My settings → Apps → Developer console → Personal access token',
  notion: 'notion.so/my-integrations → New integration → Internal token. Then share your database with that integration.',
};

interface Connection { provider: Provider; targetId: string; targetName: string; doneField?: NotionDoneField; }

class ApiError extends Error {}

async function http(url: string, init: { method?: string; headers: Record<string, string>; body?: unknown }): Promise<any> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  let json: any;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  if (!res.ok) {
    const msg = json?.message || json?.errors?.[0]?.message || json?.raw?.slice?.(0, 200) || res.statusText;
    throw new ApiError(`${res.status} ${msg}`);
  }
  return json;
}

// ---------------- Provider clients ----------------

interface Client {
  listTargets(): Promise<{ id: string; name: string }[]>;
  prepare?(targetId: string): Promise<Partial<Connection>>;
  fetchOpen(conn: Connection): Promise<ExternalItem[]>;
  markDone(conn: Connection, itemId: string): Promise<void>;
}

function linear(token: string): Client {
  const gql = async (query: string, variables: Record<string, unknown> = {}) => {
    const r = await http('https://api.linear.app/graphql', { method: 'POST', headers: { Authorization: token }, body: { query, variables } });
    if (r.errors?.length) throw new ApiError(r.errors[0].message);
    return r.data;
  };
  return {
    async listTargets() {
      const d = await gql('query { teams(first: 100) { nodes { id name key } } }');
      return d.teams.nodes.map((t: any) => ({ id: t.id, name: `${t.name} (${t.key})` }));
    },
    async fetchOpen(conn) {
      const d = await gql(
        `query($team: ID!) { issues(first: 100, filter: { team: { id: { eq: $team } }, state: { type: { nin: ["completed", "canceled"] } } }) {
           nodes { id identifier title description url priority } } }`,
        { team: conn.targetId });
      return d.issues.nodes.map(mapLinearIssue);
    },
    async markDone(conn, itemId) {
      const d = await gql(
        `query($team: String!) { team(id: $team) { states(filter: { type: { eq: "completed" } }) { nodes { id name position } } } }`,
        { team: conn.targetId });
      const states = [...d.team.states.nodes].sort((a: any, b: any) => a.position - b.position);
      if (!states.length) throw new ApiError('Team has no "completed" workflow state');
      const u = await gql(`mutation($id: String!, $state: String!) { issueUpdate(id: $id, input: { stateId: $state }) { success } }`,
        { id: itemId, state: states[0].id });
      if (!u.issueUpdate.success) throw new ApiError('Linear refused the update');
    },
  };
}

function asana(token: string): Client {
  const base = 'https://app.asana.com/api/1.0';
  const h = { Authorization: `Bearer ${token}` };
  return {
    async listTargets() {
      const ws = (await http(`${base}/workspaces?limit=100`, { headers: h })).data as any[];
      const out: { id: string; name: string }[] = [];
      for (const w of ws) {
        const ps = (await http(`${base}/projects?workspace=${w.gid}&archived=false&limit=100&opt_fields=name`, { headers: h })).data as any[];
        for (const p of ps) out.push({ id: p.gid, name: `${p.name} — ${w.name}` });
      }
      return out;
    },
    async fetchOpen(conn) {
      const r = await http(
        `${base}/projects/${conn.targetId}/tasks?completed_since=now&limit=100&opt_fields=name,notes,permalink_url,completed,tags.name`,
        { headers: h });
      return (r.data as any[]).map(mapAsanaTask).filter((x): x is ExternalItem => !!x);
    },
    async markDone(_conn, itemId) {
      await http(`${base}/tasks/${itemId}`, { method: 'PUT', headers: h, body: { data: { completed: true } } });
    },
  };
}

function notion(token: string): Client {
  const base = 'https://api.notion.com/v1';
  const h = { Authorization: `Bearer ${token}`, 'Notion-Version': '2022-06-28' };
  return {
    async listTargets() {
      const r = await http(`${base}/search`, { method: 'POST', headers: h, body: { filter: { property: 'object', value: 'database' }, page_size: 100 } });
      return (r.results as any[]).map(db => ({ id: db.id, name: notionDatabaseTitle(db) }));
    },
    async prepare(targetId) {
      const db = await http(`${base}/databases/${targetId}`, { headers: h });
      return { doneField: findNotionDoneField(db.properties) };
    },
    async fetchOpen(conn) {
      const items: ExternalItem[] = [];
      let cursor: string | undefined;
      do {
        const r = await http(`${base}/databases/${conn.targetId}/query`, {
          method: 'POST', headers: h, body: { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) },
        });
        for (const p of r.results as any[]) { const it = mapNotionPage(p, conn.doneField); if (it) items.push(it); }
        cursor = r.has_more ? r.next_cursor : undefined;
      } while (cursor && items.length < 300);
      return items;
    },
    async markDone(conn, itemId) {
      if (!conn.doneField) throw new ApiError('This database has no Status/Select "Done" option or checkbox to set');
      await http(`${base}/pages/${itemId}`, { method: 'PATCH', headers: h, body: { properties: notionDoneUpdate(conn.doneField) } });
    },
  };
}

const CLIENTS: Record<Provider, (token: string) => Client> = { linear, asana, notion };

// ---------------- Wiring ----------------

export class Integrations {
  constructor(private context: vscode.ExtensionContext, private store: TaskStore) {}

  private tokenKey(p: Provider) { return `agenticPm.token.${p}`; }
  private connections(): Connection[] { return this.context.workspaceState.get<Connection[]>('agenticPm.connections', []); }
  private async saveConnections(c: Connection[]) { await this.context.workspaceState.update('agenticPm.connections', c); }

  /** The stored API key for a provider (used in memory by the sync engine; never shown or logged). */
  async token(p: Provider): Promise<string | undefined> { return this.context.secrets.get(this.tokenKey(p)); }

  private async client(p: Provider): Promise<Client | undefined> {
    const token = await this.context.secrets.get(this.tokenKey(p));
    return token ? CLIENTS[p](token) : undefined;
  }

  async connect() {
    const pick = await vscode.window.showQuickPick(
      (Object.keys(LABEL) as Provider[]).map(p => ({
        label: LABEL[p], p,
        description: this.connections().find(c => c.provider === p) ? `connected: ${this.connections().find(c => c.provider === p)!.targetName}` : undefined,
      })),
      { title: 'Proofboard: connect a project tool' });
    if (!pick) return;
    const p = pick.p;

    let token = await this.context.secrets.get(this.tokenKey(p));
    if (token) {
      const reuse = await vscode.window.showQuickPick(['Use saved token', 'Enter a new token'], { title: `${LABEL[p]} token` });
      if (!reuse) return;
      if (reuse !== 'Use saved token') token = undefined;
    }
    if (!token) {
      token = await vscode.window.showInputBox({
        title: `${LABEL[p]} API token`, prompt: TOKEN_HELP[p], password: true, ignoreFocusOut: true,
      });
      if (!token) return;
    }

    const client = CLIENTS[p](token.trim());
    let targets: { id: string; name: string }[];
    try {
      targets = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Proofboard: connecting to ${LABEL[p]}…` },
        () => client.listTargets());
    } catch (e: any) {
      vscode.window.showErrorMessage(`Proofboard: ${LABEL[p]} rejected the token or request. ${e.message}`);
      return;
    }
    await this.context.secrets.store(this.tokenKey(p), token.trim());
    if (!targets.length) {
      vscode.window.showWarningMessage(p === 'notion'
        ? 'Proofboard: no databases visible. In Notion, open your database → ••• → Connections → add your integration.'
        : `Proofboard: no ${p === 'linear' ? 'teams' : 'projects'} found for this token.`);
      return;
    }
    const target = await vscode.window.showQuickPick(targets.map(t => ({ label: t.name, t })),
      { title: `Which ${p === 'linear' ? 'team' : p === 'asana' ? 'project' : 'database'} should this workspace sync with?` });
    if (!target) return;

    let extra: Partial<Connection> = {};
    try { extra = (await client.prepare?.(target.t.id)) ?? {}; } catch (e: any) {
      vscode.window.showErrorMessage(`Proofboard: could not read ${LABEL[p]} schema. ${e.message}`);
      return;
    }
    if (p === 'notion' && !extra.doneField) {
      vscode.window.showWarningMessage('Proofboard: this database has no Status/Select with a "Done" option or a checkbox. Import works; marking done in Notion will not.');
    }
    const conn: Connection = { provider: p, targetId: target.t.id, targetName: target.t.name, ...extra };
    await this.saveConnections([...this.connections().filter(c => c.provider !== p), conn]);
    const now = await vscode.window.showInformationMessage(`Proofboard: connected to ${LABEL[p]} (${conn.targetName}).`, 'Import now');
    if (now) await this.sync(p);
  }

  async sync(only?: Provider) {
    const conns = this.connections().filter(c => !only || c.provider === only);
    if (!conns.length) {
      const go = await vscode.window.showInformationMessage('Proofboard: no project tool connected in this workspace.', 'Connect');
      if (go) await this.connect();
      return;
    }
    for (const conn of conns) {
      const client = await this.client(conn.provider);
      if (!client) { vscode.window.showWarningMessage(`Proofboard: ${LABEL[conn.provider]} token missing. Run "Connect Project Tool".`); continue; }
      let items: ExternalItem[];
      try {
        items = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Proofboard: fetching from ${LABEL[conn.provider]}…` },
          () => client.fetchOpen(conn));
      } catch (e: any) {
        vscode.window.showErrorMessage(`Proofboard: ${LABEL[conn.provider]} fetch failed. ${e.message}`);
        continue;
      }
      const known = new Set(this.store.tasks
        .filter(t => t.source?.type === 'external' && t.source.provider === conn.provider)
        .map(t => (t.source as any).id));
      const fresh = items.filter(i => !known.has(i.id));
      if (!fresh.length) { vscode.window.showInformationMessage(`Proofboard: nothing new in ${LABEL[conn.provider]}.`); continue; }
      const picks = await vscode.window.showQuickPick(
        fresh.map(i => ({ label: i.title, description: i.priority, detail: i.description?.slice(0, 120), picked: true, i })),
        { canPickMany: true, title: `Import ${fresh.length} items from ${LABEL[conn.provider]} (${conn.targetName})` });
      if (!picks?.length) continue;
      await this.store.addMany(picks.map(({ i }) => ({
        title: i.title, description: i.description, priority: i.priority,
        source: { type: 'external' as const, provider: conn.provider, id: i.id, url: i.url },
      })));
      vscode.window.showInformationMessage(`Proofboard: imported ${picks.length} from ${LABEL[conn.provider]}.`);
    }
  }

  async disconnect() {
    const conns = this.connections();
    if (!conns.length) { vscode.window.showInformationMessage('Proofboard: nothing connected.'); return; }
    const pick = await vscode.window.showQuickPick(conns.map(c => ({ label: LABEL[c.provider], description: c.targetName, c })),
      { title: 'Disconnect which tool?' });
    if (!pick) return;
    await this.saveConnections(conns.filter(c => c.provider !== pick.c.provider));
    const forget = await vscode.window.showQuickPick(['Keep saved token (other workspaces may use it)', 'Delete saved token'],
      { title: `${LABEL[pick.c.provider]} token` });
    if (forget === 'Delete saved token') await this.context.secrets.delete(this.tokenKey(pick.c.provider));
    vscode.window.showInformationMessage(`Proofboard: disconnected ${LABEL[pick.c.provider]}.`);
  }

  /** Called when a task reaches done. Updating the external tool is visible to others, so always ask. */
  async offerMarkDone(task: Task) {
    // Linear tasks are handled by two-way sync (status, PR, report), not this one-shot prompt.
    if (task.source?.type !== 'external' || task.source.provider === 'linear') return;
    const src = task.source;
    const conn = this.connections().find(c => c.provider === src.provider);
    const client = conn && await this.client(src.provider);
    if (!conn || !client) return;
    const choice = await vscode.window.showInformationMessage(
      `"${task.title}" is done. Mark it done in ${LABEL[src.provider]} too?`, `Mark done in ${LABEL[src.provider]}`, 'Not now');
    if (!choice?.startsWith('Mark')) return;
    try {
      await client.markDone(conn, src.id);
      (this.store.get(task.id)?.log ?? []).push({ at: new Date().toISOString(), text: `Marked done in ${LABEL[src.provider]}` });
      await this.store.save();
      vscode.window.showInformationMessage(`Proofboard: marked done in ${LABEL[src.provider]}.`);
    } catch (e: any) {
      vscode.window.showErrorMessage(`Proofboard: ${LABEL[src.provider]} update failed. ${e.message}`);
    }
  }

  openExternal(task: Task) {
    if (task.source?.type === 'external' && task.source.url) vscode.env.openExternal(vscode.Uri.parse(task.source.url));
  }
}
