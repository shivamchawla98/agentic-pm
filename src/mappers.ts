// Pure mapping from provider API responses to tasks. No `vscode` import, so it is unit-tested.

export interface ExternalItem {
  id: string;
  title: string;
  description?: string;
  url?: string;
  priority: 'high' | 'medium' | 'low';
}

// ----- Linear (GraphQL). priority: 0 none, 1 urgent, 2 high, 3 medium, 4 low -----
export function mapLinearIssue(n: any): ExternalItem {
  const p = Number(n?.priority ?? 0);
  return {
    id: String(n.id),
    title: n.identifier ? `${n.identifier} ${n.title}` : String(n.title),
    description: n.description ? String(n.description).slice(0, 2000) : undefined,
    url: n.url,
    priority: p === 1 || p === 2 ? 'high' : p === 4 ? 'low' : 'medium',
  };
}

// ----- Asana (REST). Uses tags/custom fields loosely; defaults to medium. -----
export function mapAsanaTask(t: any): ExternalItem | undefined {
  if (!t || t.completed) return undefined;
  const name = String(t.name ?? '').trim();
  if (!name) return undefined; // Asana section headers come back as empty-named tasks
  const tagNames: string[] = (t.tags ?? []).map((x: any) => String(x?.name ?? ''));
  return {
    id: String(t.gid),
    title: name,
    description: t.notes ? String(t.notes).slice(0, 2000) : undefined,
    url: t.permalink_url,
    priority: tagNames.some(n => /urgent|high|p0|p1/i.test(n)) ? 'high' : 'medium',
  };
}

// ----- Notion (databases). Title = the property of type "title". Done = status/select/checkbox. -----
export interface NotionDoneField { name: string; type: 'status' | 'select' | 'checkbox'; doneOption?: string; }

const DONE_RE = /^(done|complete|completed|finished|shipped|closed)$/i;

/** Picks the property that represents "done" from a database schema. */
export function findNotionDoneField(properties: Record<string, any>): NotionDoneField | undefined {
  const entries = Object.entries(properties ?? {});
  for (const type of ['status', 'select'] as const) {
    for (const [name, prop] of entries) {
      if (prop?.type !== type) continue;
      const opts: any[] = prop[type]?.options ?? [];
      const done = opts.find(o => DONE_RE.test(String(o?.name ?? '')));
      if (done) return { name, type, doneOption: done.name };
    }
  }
  const cb = entries.find(([, p]) => p?.type === 'checkbox');
  return cb ? { name: cb[0], type: 'checkbox' } : undefined;
}

function plain(rich: any[] | undefined): string {
  return (rich ?? []).map(r => r?.plain_text ?? '').join('').trim();
}

export function isNotionPageDone(page: any, field?: NotionDoneField): boolean {
  if (!field) return false;
  const prop = page?.properties?.[field.name];
  if (!prop) return false;
  if (field.type === 'checkbox') return prop.checkbox === true;
  const name = prop[field.type]?.name;
  return typeof name === 'string' && DONE_RE.test(name);
}

export function mapNotionPage(page: any, field?: NotionDoneField): ExternalItem | undefined {
  if (!page || page.archived || page.in_trash || isNotionPageDone(page, field)) return undefined;
  const props: Record<string, any> = page.properties ?? {};
  const titleProp = Object.values(props).find((p: any) => p?.type === 'title');
  const title = plain(titleProp?.title);
  if (!title) return undefined;
  const prio = Object.entries(props).find(([k, p]: any) => /priority/i.test(k) && p?.type === 'select')?.[1] as any;
  const prioName = String(prio?.select?.name ?? '');
  return {
    id: String(page.id),
    title,
    url: page.url,
    priority: /urgent|high|p0|p1/i.test(prioName) ? 'high' : /low|p3/i.test(prioName) ? 'low' : 'medium',
  };
}

export function notionDoneUpdate(field: NotionDoneField): Record<string, any> {
  if (field.type === 'checkbox') return { [field.name]: { checkbox: true } };
  return { [field.name]: { [field.type]: { name: field.doneOption } } };
}

export function notionDatabaseTitle(db: any): string {
  return plain(db?.title) || 'Untitled database';
}
