import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, TextareaState, Textarea } from "gpui-base";
import { theme } from "herdr";

const validID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const validRevision = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const pageSize = 20;

export function initMemory(view) {
  const state = view.memoryState = {
    project: view.project && { ...view.project }, rows: [], mode: "list", request: 0, limit: pageSize,
    query: InputState.new({ placeholder: "기억 검색" }),
    id: InputState.new({ placeholder: "예: retry-policy" }),
    description: InputState.new({ placeholder: "한 줄 설명" }),
    body: TextareaState.new({ placeholder: "기억할 내용을 입력하세요", rows: 7 }),
  };
  state.query.on("submit", (_, cx) => {
    if (current(view, state) && view.page === "memory" && state.mode === "list") search(view, cx);
  });
}

function current(view, state) {
  return state === view.memoryState && state.project?.id === view.project?.id && state.project?.root === view.project?.root;
}

export function refreshMemory(view, cx) {
  const previous = view.memoryState;
  if (!current(view, previous)) {
    // A fresh editor also clears the undo history when leaving a folder.
    for (const field of [previous.query, previous.id, previous.description, previous.body]) field.release();
    initMemory(view);
  }
  if (view.project && view.page === "memory" && view.memoryState.mode === "list") search(view, cx);
}

function search(view, cx, notice = "") {
  const state = view.memoryState;
  const project = state.project;
  const query = state.query.value().trim();
  const request = ++state.request;
  Object.assign(state, { rows: [], limit: pageSize, notice, loading: true, submitted: query });
  cx.notify();
  cx.spawn(async cx => {
    try {
      const args = ["memory", query ? "search" : "list", "--project", project.id];
      if (query) args.push("--query", query, "--limit", "100");
      const result = await view.command(args, project);
      if (!current(view, state) || request !== state.request) return;
      if (result.code !== 0) throw new Error();
      const data = JSON.parse(result.stdout);
      if (data.project_id !== project.id) throw new Error();
      const rows = query ? data.hits.map(hit => hit.memory) : data.memories;
      // Sniffer returns the authorized snapshot, including inherited scopes and the original blob revision.
      if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id !== "string" || !validID.test(row.id) ||
        typeof row.description !== "string" || typeof row.body !== "string" || typeof row.scope_id !== "string" ||
        !(row.scope_id === "project:" + project.id || row.scope_id === "global" || /^(group|folder):[a-z0-9_-]+$/.test(row.scope_id)))) {
        throw new Error();
      }
      state.rows = rows;
    } catch {
      if (!current(view, state) || request !== state.request) return;
      state.notice = (notice ? notice + " " : "") + "기억을 불러오지 못했습니다. 프로젝트 연결과 Sniffer 설치를 확인하세요.";
    }
    state.loading = false;
    cx.notify();
  });
}

function editable(item, project) {
  return item.scope_id === "project:" + project.id && !item.read_only && item.by !== "human" && !item.status &&
    (item.by || !item.key?.startsWith("agreement:")) &&
    typeof item.revision === "string" && validRevision.test(item.revision);
}

function edit(state, item, cx) {
  state.mode = "edit";
  state.item = item;
  state.notice = "";
  state.id.set_value(item?.id ?? "");
  state.description.set_value(item?.description ?? "");
  state.body.set_value(item?.body ?? "");
  cx.notify();
}

function save(view, state, cx) {
  if (!current(view, state) || state.saving || state.mode !== "edit") return;
  const item = state.item;
  if (item && !editable(item, state.project)) return;
  const draft = {
    id: item?.id ?? state.id.value().trim(),
    revision: item ? item.revision : "new",
    description: state.description.value().trim(),
    body: state.body.value(),
  };
  if (!validID.test(draft.id) || !draft.description || !draft.body.trim()) {
    state.notice = !validID.test(draft.id)
      ? "ID는 영문 소문자나 숫자로 시작해 64자 이내로 적으세요. -와 _도 쓸 수 있습니다."
      : "설명과 본문을 모두 채워 주세요.";
    cx.notify();
    return;
  }
  state.saving = true;
  state.notice = "";
  cx.notify();
  cx.spawn(async cx => {
    let saved;
    try { saved = await view.saveMemory(state.project, draft); }
    catch { saved = false; }
    if (!current(view, state)) return;
    state.saving = false;
    if (!saved) {
      state.notice = "저장을 확인하지 못했습니다. 입력한 내용은 유지됩니다. 같은 ID가 있거나 원본이 바뀌었는지 확인하세요.";
      cx.notify();
      return;
    }
    state.mode = "list";
    state.item = null;
    state.query.set_value("");
    search(view, cx, "기억을 저장했습니다.");
  });
}

function editor(view, state) {
  const t = theme();
  const form = v_flex().w_full().min_w(0).gap(8)
    .child(view.heading(state.item ? "기억 수정" : "새 기억"))
    .child(view.note(state.project.id + " 프로젝트에 저장합니다."));
  if (state.saving) return form.child(view.note("기억을 저장하는 중입니다."));
  if (state.item) form.child(view.note("ID · " + state.item.id));
  else form.child(view.field(state.id, "memory-id"));
  form.child(view.field(state.description, "memory-description"))
    .child(Textarea.new(state.body).id("memory-body").w_full().h(156).p(10).rounded(8)
      .border_1().border_color(t.input).bg(t.background).text_color(t.foreground).text_size(13));
  if (state.notice) form.child(view.note(state.notice));
  return form.child(h_flex().gap(8)
    .child(view.button("memory-save", "저장", cx => save(view, state, cx), true))
    .child(view.button("memory-cancel", "취소", cx => {
      state.mode = state.item ? "read" : "list";
      state.notice = "";
      cx.notify();
    })));
}

function scopeName(scope) {
  if (scope === "global") return "전체";
  if (scope.startsWith("group:")) return "그룹 · " + scope.slice(6);
  return scope.startsWith("folder:") ? "이 폴더" : "프로젝트";
}

export function memory(view) {
  const state = view.memoryState;
  if (!view.project || !current(view, state)) return view.note("프로젝트를 선택하면 기억을 확인할 수 있습니다.");
  if (state.mode === "edit") return editor(view, state);
  const t = theme();
  const panel = v_flex().w_full().min_w(0).gap(10);
  if (state.mode === "read") {
    const item = state.item;
    const canEdit = editable(item, state.project);
    const actions = h_flex().gap(8)
      .child(view.button("memory-back", "목록", cx => { state.mode = "list"; state.item = null; cx.notify(); }));
    if (canEdit) actions.child(view.button("memory-edit", "수정", cx => edit(state, item, cx)));
    return panel.child(actions)
      .child(div().font_semibold().text_size(14).child(item.description))
      .child(view.note(scopeName(item.scope_id) + " · " + item.id + (canEdit ? "" : " · 읽기 전용")))
      .child(div().w_full().text_size(13).line_height("20px").child(item.body));
  }

  panel.child(h_flex().items_center().justify_between()
    .child(view.heading("기억"))
    .child(view.button("memory-new", "새 기억", cx => edit(state, null, cx), true, state.loading)))
    .child(h_flex().items_center().gap(6)
      .child(div().flex_1().min_w(0).child(view.field(state.query, "memory-query")))
      .child(view.button("memory-search", "검색", cx => search(view, cx))));
  if (state.notice) panel.child(view.note(state.notice));
  if (state.loading) return panel.child(view.note("기억을 불러오는 중입니다."));
  if (state.submitted) panel.child(view.button("memory-clear", "전체 보기", cx => { state.query.set_value(""); search(view, cx); }));
  if (!state.rows.length && !state.notice) return panel.child(view.note(state.submitted ? "검색 결과가 없습니다." : "등록된 기억이 없습니다."));
  const list = v_flex().w_full().gap(2);
  for (const item of state.rows.slice(0, state.limit)) {
    list.child(v_flex().id("memory-row-" + item.id).w_full().gap(4).p(8).rounded(6)
      .cursor_pointer().hover(style => style.bg(t.raised))
      .on_click((_, cx) => {
        if (!current(view, state)) return;
        state.mode = "read";
        state.item = item;
        state.notice = "";
        cx.notify();
      })
      .child(div().truncate().text_size(13).font_medium().child(item.description))
      .child(div().truncate().text_size(11).text_color(t.muted).child(scopeName(item.scope_id) + " · " + item.id)));
  }
  panel.child(list);
  if (state.rows.length > state.limit) panel.child(view.button("memory-more", "더 보기", cx => { state.limit += pageSize; cx.notify(); }));
  return panel;
}
