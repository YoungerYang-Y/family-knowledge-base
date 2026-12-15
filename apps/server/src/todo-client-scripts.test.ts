import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { parseChecklistStats } from './admin/ui/tabs/todo-primitives.js';
import { TODO_KANBAN_CLIENT_JS } from './admin/ui/todo-client-scripts.js';

function loadClient(elements: Record<string, unknown>, fetch: unknown) {
  const replaceState = vi.fn();
  const toast = vi.fn();
  const bindings = {
    window: { location: { href: 'http://localhost/?tab=todos' } },
    URL, URLSearchParams, FormData, fetch,
    document: { addEventListener: vi.fn(), getElementById: (id: string) => elements[id] ?? null },
    history: { replaceState }, showAdminToast: toast,
  };
  const client = runInNewContext(TODO_KANBAN_CLIENT_JS + '\n({ fetchTodoBoard, toggleTodoDrawerChecklistItem })', bindings) as {
    fetchTodoBoard(): Promise<void>;
    toggleTodoDrawerChecklistItem(id: string, index: number, button: null): Promise<void>;
  };
  return { ...client, replaceState, toast };
}

function drawer() {
  const original = '- [ ] A\n- [ ] B';
  const body = { value: original, defaultValue: original, readOnly: false };
  const version = { value: '1' };
  const form = { querySelector: (s: string) => s.startsWith('textarea') ? body : version };
  const panel = {
    querySelector: (s: string) => s.startsWith('form') ? form : null,
    querySelectorAll: () => [],
  };
  const fetch = vi.fn(async (_url: string, _opts: { body: FormData }) => ({
    ok: true, json: async () => ({ status: 'COMMITTED', version: Number(version.value) + 1 }),
  }));
  const client = loadClient({ 'todo-drawer-panel': panel }, fetch);
  const toggle = (i: number) => client.toggleTodoDrawerChecklistItem('todo', i, null);
  return { original, body, version, fetch, toggle, panel, toast: client.toast };
}

describe('待办抽屉步骤', () => {
  it('正文换序后不按预览的旧行号保存，撤销编辑后仍可连续勾选', async () => {
    const { original, body, version, fetch, toggle, toast } = drawer();
    body.value = '- [ ] B\n- [ ] A';
    await toggle(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('先保存'), true);
    body.value = original;
    await toggle(0);
    await toggle(1);
    expect(fetch.mock.calls.map(([, opts]) => [opts.body.get('base_version'), opts.body.get('body')])).toEqual([
      ['1', '- [x] A\n- [ ] B'],
      ['2', '- [x] A\n- [x] B'],
    ]);
    expect(version.value).toBe('3');
  });

  it('保存期间正文只读，迟到的成功响应不覆盖新编辑或遗留旧版本', async () => {
    const { body, toggle, version } = drawer();
    const pending = toggle(0);
    expect(body.readOnly).toBe(true);
    body.value = '用户的新内容';
    await pending;
    expect(body.readOnly).toBe(false);
    expect(body.value).toBe('用户的新内容');
    expect(version.value).toBe('2');
  });

  it('按文本框换行规则计算行号，保留空行', () => {
    expect(parseChecklistStats('\n说明\r- [ ] A\r\n- [ ] B').lines.map(line => line.rawLineIndex)).toEqual([1, 2, 3]);
  });

  it('切换抽屉后旧请求不修改新表单的版本', async () => {
    const { panel, toggle, body } = drawer();
    const pending = toggle(0);
    const otherVersion = { value: '8' };
    panel.querySelector = () => null;
    panel.querySelectorAll = vi.fn().mockReturnValue([otherVersion]);
    await pending;
    expect(otherVersion.value).toBe('8');
    expect(body.readOnly).toBe(false);
  });
});

describe('待办看板刷新', () => {
  it('旧响应在解析 JSON 后才完成时仍不覆盖新筛选、统计和 URL', async () => {
    const body = { innerHTML: '', style: { opacity: '' } };
    const filter = { value: '整理' };
    const kpi = { textContent: '' };
    const pending: Array<(data: unknown) => void> = [];
    const fetch = async () => ({ ok: true, json: () => new Promise(resolve => pending.push(resolve)) });
    const client = loadClient({ 'todo-board-body': body, 'todo-kw-filter': filter, 'todo-kpi-doing': kpi }, fetch);
    const oldRequest = client.fetchTodoBoard();
    await new Promise<void>(resolve => setImmediate(resolve));
    filter.value = '整理书房';
    const newRequest = client.fetchTodoBoard();
    await new Promise<void>(resolve => setImmediate(resolve));
    pending[1]!({ boardHtml: '新卡片', summary: { doingCount: 2 } });
    await newRequest;
    pending[0]!({ boardHtml: '旧卡片', summary: { doingCount: 1 } });
    await oldRequest;
    expect(body.innerHTML).toBe('新卡片');
    expect(kpi.textContent).toBe('2');
    expect(client.replaceState).toHaveBeenCalledTimes(1);
    expect(new URL(client.replaceState.mock.calls[0]![2]).searchParams.get('tq')).toBe('整理书房');
  });

  it('旧请求先结束时不提前解除新请求的加载状态', async () => {
    const body = { innerHTML: '', style: { opacity: '' } };
    const pending: Array<(response: unknown) => void> = [];
    const client = loadClient({ 'todo-board-body': body }, () => new Promise(resolve => pending.push(resolve)));
    const oldRequest = client.fetchTodoBoard();
    const newRequest = client.fetchTodoBoard();
    pending[0]!({ ok: false });
    await oldRequest;
    expect(body.style.opacity).toBe('0.6');
    pending[1]!({ ok: true, json: async () => ({ boardHtml: '最新' }) });
    await newRequest;
    expect(body.innerHTML).toBe('最新');
    expect(body.style.opacity).toBe('');
  });
});
