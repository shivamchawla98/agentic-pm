// Tracker clients for two-way sync (PRD R21). No vscode import: transports are injected, so tests run them
// against fakes and the extension wires real ones (gh CLI for GitHub, Linear GraphQL with the stored key).
import { TrackerRef } from './schema';
import { TrackerIssue, SyncOp, RemoteState } from './sync';

export interface Tracker {
  fetch(ref: TrackerRef): Promise<TrackerIssue>;
  /** Performs one write. create_subtask returns the new issue's ref. */
  apply(op: SyncOp): Promise<TrackerRef | void>;
}

// ---------- GitHub (REST via `gh api`, so the user's gh login is used and no token is handled here) ----------

export type GhRunner = (args: string[], input?: string) => Promise<{ code: number; stdout: string; stderr: string }>;

export function githubTracker(gh: GhRunner, defaultRepo?: string): Tracker {
  const api = async (method: string, path: string, body?: object) => {
    const args = ['api', '-X', method, '-H', 'Accept: application/vnd.github+json', path, ...(body ? ['--input', '-'] : [])];
    const r = await gh(args, body ? JSON.stringify(body) : undefined);
    if (r.code !== 0) throw new Error(`GitHub ${method} ${path}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    return r.stdout.trim() ? JSON.parse(r.stdout) : {};
  };
  const repoOf = (ref: TrackerRef) => {
    const repo = ref.repo ?? defaultRepo;
    if (!repo) throw new Error('No GitHub repository for this issue');
    return repo;
  };
  return {
    async fetch(ref) {
      const i = await api('GET', `repos/${repoOf(ref)}/issues/${ref.number}`);
      return {
        id: String(i.number), number: i.number, url: i.html_url, title: String(i.title),
        state: i.state === 'closed' ? (i.state_reason === 'not_planned' ? 'canceled' : 'closed') : 'open',
        stateName: i.state_reason ? `${i.state} (${i.state_reason})` : i.state,
        assignee: i.assignees?.[0]?.login ?? i.assignee?.login, updatedAt: i.updated_at,
      };
    },
    async apply(op) {
      const repo = op.kind === 'create_subtask' ? repoOf(op.parent) : repoOf(op.ref);
      switch (op.kind) {
        case 'comment':
          await api('POST', `repos/${repo}/issues/${op.ref.number}/comments`, { body: op.body });
          return;
        case 'link_pr':
          await api('POST', `repos/${repo}/issues/${op.ref.number}/comments`, { body: `Pull request: ${op.url}\n\n_Linked by Agentic PM._` });
          return;
        case 'set_state': {
          const patch: Record<RemoteState, object | undefined> = {
            done: { state: 'closed', state_reason: 'completed' },
            canceled: { state: 'closed', state_reason: 'not_planned' },
            open: { state: 'open' }, started: undefined, review: undefined,
          };
          if (patch[op.to]) await api('PATCH', `repos/${repo}/issues/${op.ref.number}`, patch[op.to]);
          return;
        }
        case 'create_subtask': {
          const i = await api('POST', `repos/${repo}/issues`, { title: op.title, body: op.body });
          try {
            // Native sub-issues take the REST id (not the number).
            await api('POST', `repos/${repo}/issues/${op.parent.number}/sub_issues`, { sub_issue_id: i.id });
          } catch {
            await api('POST', `repos/${repo}/issues/${op.parent.number}/comments`, { body: `Sub-task: #${i.number}\n\n_Linked by Agentic PM._` });
          }
          return { tracker: 'github', id: String(i.number), number: i.number, url: i.html_url, repo };
        }
      }
    },
  };
}

// ---------- Linear (GraphQL) ----------

export type Gql = (query: string, variables?: Record<string, unknown>) => Promise<any>;

/** GraphQL over fetch with the user's API key (from SecretStorage). */
export function linearGql(token: string, endpoint = 'https://api.linear.app/graphql'): Gql {
  return async (query, variables = {}) => {
    const res = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: token }, body: JSON.stringify({ query, variables }) });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || json.errors?.length) throw new Error(`Linear: ${json.errors?.[0]?.message ?? res.statusText}`);
    return json.data;
  };
}

const STATE_TYPE: Record<string, TrackerIssue['state']> = { completed: 'closed', canceled: 'canceled', started: 'started' };

export function linearTracker(gql: Gql): Tracker {
  const teamOf = new Map<string, string>();
  const states = new Map<string, { id: string; name: string; type: string; position: number }[]>();
  const teamStates = async (teamId: string) => {
    if (!states.has(teamId)) {
      const d = await gql(`query($id: String!) { team(id: $id) { states { nodes { id name type position } } } }`, { id: teamId });
      states.set(teamId, [...d.team.states.nodes].sort((a: any, b: any) => a.position - b.position));
    }
    return states.get(teamId)!;
  };
  /**
   * Workflow state for a target: "In Review"-like started state for review (or, in a team without one, its
   * In Progress state, so the issue does not sit in Backlog while it waits for review), first started
   * (non-review) state for started.
   */
  const pick = (list: { id: string; name: string; type: string }[], to: RemoteState) => {
    const started = list.filter(s => s.type === 'started');
    switch (to) {
      case 'review': return started.find(s => /review/i.test(s.name)) ?? started.find(s => !/review/i.test(s.name)) ?? started[0];
      case 'started': return started.find(s => !/review/i.test(s.name)) ?? started[0];
      case 'done': return list.find(s => s.type === 'completed');
      case 'canceled': return list.find(s => s.type === 'canceled');
      case 'open': return list.find(s => s.type === 'unstarted') ?? list.find(s => s.type === 'backlog');
    }
  };
  return {
    async fetch(ref) {
      const d = await gql(`query($id: String!) { issue(id: $id) { id identifier title url updatedAt state { name type } assignee { name displayName } team { id } } }`, { id: ref.id });
      const i = d.issue;
      if (!i) throw new Error(`Linear issue ${ref.id} not found`);
      teamOf.set(i.id, i.team.id);
      return {
        id: i.id, url: i.url, title: i.identifier ? `${i.identifier} ${i.title}` : i.title,
        state: STATE_TYPE[i.state?.type] ?? 'open', stateName: i.state?.name,
        assignee: i.assignee?.displayName ?? i.assignee?.name, updatedAt: i.updatedAt,
      };
    },
    async apply(op) {
      switch (op.kind) {
        case 'comment': {
          const d = await gql(`mutation($i: CommentCreateInput!) { commentCreate(input: $i) { success } }`, { i: { issueId: op.ref.id, body: op.body } });
          if (!d.commentCreate.success) throw new Error('Linear refused the comment');
          return;
        }
        case 'link_pr': {
          const d = await gql(`mutation($id: String!, $url: String!, $t: String) { attachmentLinkURL(issueId: $id, url: $url, title: $t) { success } }`, { id: op.ref.id, url: op.url, t: 'Pull request' });
          if (!d.attachmentLinkURL.success) throw new Error('Linear refused the link');
          return;
        }
        case 'set_state': {
          const team = teamOf.get(op.ref.id) ?? (await gql(`query($id: String!) { issue(id: $id) { team { id } } }`, { id: op.ref.id })).issue.team.id;
          const s = pick(await teamStates(team), op.to);
          if (!s) return; // e.g. a team without any started state: the comment still goes out
          const d = await gql(`mutation($id: String!, $s: String!) { issueUpdate(id: $id, input: { stateId: $s }) { success } }`, { id: op.ref.id, s: s.id });
          if (!d.issueUpdate.success) throw new Error('Linear refused the state change');
          return;
        }
        case 'create_subtask': {
          const team = teamOf.get(op.parent.id) ?? (await gql(`query($id: String!) { issue(id: $id) { team { id } } }`, { id: op.parent.id })).issue.team.id;
          const d = await gql(`mutation($i: IssueCreateInput!) { issueCreate(input: $i) { success issue { id identifier url } } }`,
            { i: { teamId: team, parentId: op.parent.id, title: op.title, description: op.body } });
          if (!d.issueCreate.success) throw new Error('Linear refused the sub-issue');
          return { tracker: 'linear', id: d.issueCreate.issue.id, url: d.issueCreate.issue.url };
        }
      }
    },
  };
}
