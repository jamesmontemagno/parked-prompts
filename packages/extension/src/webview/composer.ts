import type { AttachmentView, ModelOption, PromptRefMessage, PromptView, RepositoryOption } from '../protocol.ts';
import { h, icon, post, request, vscodeApi } from './dom.ts';

const SAVE_DELAY_MS = 400;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const UNRESOLVED_REPOSITORY = '__unresolved__';

interface ComposerFields {
  id?: string | undefined;
  title: string;
  body: string;
  model: string;
  /** `undefined` means a legacy/new draft has not loaded its repository choice yet. */
  repositoryId?: string | undefined;
  /** The status of the prompt being edited. New prompts are drafts until parked. */
  status: PromptView['status'];
}

const emptyFields = (): ComposerFields => ({ title: '', body: '', model: '', status: 'draft' });

const readBase64 = (file: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error('The image could not be read.'));
    reader.readAsDataURL(file);
  });

/** Writes a prompt and saves it as a draft as you type, so closing the window loses nothing. */
export class Composer {
  readonly element: HTMLElement;
  #fields: ComposerFields = emptyFields();
  #attachments: AttachmentView[] = [];
  #models: ModelOption[] = [];
  #repositories: RepositoryOption[] = [];
  #currentRepositoryId: string | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Saves run one at a time, so a slow first save cannot create two drafts. */
  #queue: Promise<unknown> = Promise.resolve();
  #lastSave: Promise<boolean> = Promise.resolve(true);
  readonly #title = h('input', { class: 'composer-title', type: 'text', placeholder: 'Title (optional)', 'aria-label': 'Title', maxLength: 200 });
  readonly #body = h('textarea', { class: 'composer-body', placeholder: 'Write a prompt to save for later. Paste images, or attach files.', 'aria-label': 'Prompt text', rows: 4 });
  readonly #chips = h('div', { class: 'chips' });
  readonly #model = h('select', { 'aria-label': 'Model' });
  readonly #repository = h('select', { 'aria-label': 'Repository' });
  readonly #status = h('span', { class: 'status', role: 'status' });
  readonly #park = h('button', { class: 'primary', type: 'button', onclick: () => void this.#parkNow() }, 'Park');
  readonly #discard = h('button', { class: 'quiet', type: 'button', onclick: () => void this.#discardNow() }, 'Discard');

  constructor() {
    const attach = h('button', { class: 'icon-button', type: 'button', title: 'Attach files', 'aria-label': 'Attach files', onclick: () => void this.#pickFiles() }, icon('attach'));
    this.element = h(
      'section',
      { class: 'composer', 'aria-label': 'New prompt' },
      this.#title,
      this.#body,
      this.#chips,
      h('div', { class: 'composer-bar' }, attach, this.#model, this.#repository),
      h('div', { class: 'composer-actions' }, this.#discard, this.#park),
      this.#status,
    );
    for (const input of [this.#title, this.#body, this.#model, this.#repository]) input.addEventListener('input', () => this.#changed());
    this.#body.addEventListener('paste', event => this.#onPaste(event));
    this.#body.addEventListener('input', () => this.#grow());
    this.#body.addEventListener('keydown', event => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void this.#parkNow(); }
    });
    const saved = vscodeApi.getState() as (ComposerFields & { attachments?: AttachmentView[] }) | undefined;
    if (saved?.id || saved?.body || saved?.title) {
      this.#fields = {
        ...emptyFields(),
        ...(saved.id && { id: saved.id }),
        title: saved.title ?? '',
        body: saved.body ?? '',
        model: saved.model ?? '',
        repositoryId: saved.repositoryId,
        status: saved.status ?? 'draft',
      };
      this.#attachments = saved.attachments ?? [];
    }
    this.#render();
  }

  setModels(models: ModelOption[]): void {
    this.#models = models;
    const selected = this.#fields.model;
    const options = [{ id: '', label: 'Default model' }, ...models];
    // A saved model that is not available here still shows, rather than silently changing.
    if (selected && !models.some(model => model.id === selected)) options.push({ id: selected, label: `${selected} (unavailable)` });
    this.#model.replaceChildren(...options.map(model => h('option', { value: model.id }, model.label)));
    this.#model.value = selected;
    this.#model.hidden = this.#models.length === 0 && !selected;
  }

  setRepositories(repositories: RepositoryOption[], currentId: string | undefined): void {
    this.#repositories = repositories;
    this.#currentRepositoryId = currentId;
    if (this.#fields.repositoryId === undefined && !this.#fields.id) this.#fields.repositoryId = currentId ?? '';
    this.#renderRepositories();
  }

  #renderRepositories(): void {
    const options = this.#repositories;
    const unresolved = this.#fields.repositoryId === undefined && Boolean(this.#fields.id);
    const selected = unresolved ? UNRESOLVED_REPOSITORY : this.#fields.repositoryId ?? '';
    const selectedExists = !selected || options.some(option => option.id === selected);
    this.#repository.replaceChildren(
      ...(unresolved ? [h('option', { value: UNRESOLVED_REPOSITORY }, 'Repository unchanged')] : []),
      h('option', { value: '' }, 'No repository'),
      ...options.map(option => h('option', { value: option.id }, option.label)),
      ...(!unresolved && !selectedExists ? [h('option', { value: selected }, 'Unavailable repository')] : []),
    );
    this.#repository.value = selected;
    this.#repository.title = selected ? options.find(option => option.id === selected)?.label ?? '' : 'Not associated with a repository';
  }

  focus(): void {
    this.#body.focus();
  }

  /** Follows the list: a prompt being edited can change or vanish elsewhere. */
  syncFromList(prompts: readonly PromptView[]): void {
    const { id } = this.#fields;
    if (!id) return;
    const match = prompts.find(prompt => prompt.id === id && prompt.store === 'global');
    if (match) {
      this.#attachments = match.attachments;
      if (this.#fields.repositoryId === undefined) this.#fields.repositoryId = match.repoId ?? '';
      this.#renderRepositories();
      this.#renderChips();
    }
  }

  async load(prompt: PromptView): Promise<void> {
    const previousId = this.#fields.id;
    if (!(await this.#flush())) return;
    if (prompt.store === 'global' && prompt.id === previousId) {
      this.focus();
      return;
    }
    this.#fields = { id: prompt.id, title: prompt.title, body: prompt.body, model: prompt.model ?? '', repositoryId: prompt.repoId ?? '', status: prompt.status };
    this.#attachments = prompt.attachments;
    this.#setStatus(prompt.status === 'draft' ? 'Draft' : 'Editing');
    this.#render();
    this.focus();
  }

  async newPrompt(): Promise<void> {
    if (!(await this.#flush())) return;
    this.#reset();
    this.focus();
  }

  async preparePromptAction(ref: PromptRefMessage): Promise<boolean> {
    if (ref.store !== 'global' || ref.id !== this.#fields.id) return true;
    if (!(await this.#flush())) return false;
    if (ref.id === this.#fields.id) return true;
    this.#setStatus('The current draft changed. Please try that action again.');
    return false;
  }

  #reset(): void {
    this.#fields = { ...emptyFields(), repositoryId: this.#currentRepositoryId ?? '' };
    this.#attachments = [];
    this.#lastSave = Promise.resolve(true);
    this.#setStatus('');
    this.#render();
  }

  #render(): void {
    this.#title.value = this.#fields.title;
    this.#body.value = this.#fields.body;
    this.setModels(this.#models);
    this.#renderRepositories();
    this.#renderChips();
    this.#updateButtons();
    this.#grow();
    this.#persist();
  }

  #grow(): void {
    this.#body.style.height = 'auto';
    this.#body.style.height = `${Math.min(this.#body.scrollHeight + 2, 320)}px`;
  }

  #persist(): void {
    vscodeApi.setState({ ...this.#fields, attachments: this.#attachments });
  }

  #renderChips(): void {
    this.#chips.replaceChildren(...this.#attachments.map(item => this.#chip(item)));
    this.#chips.hidden = this.#attachments.length === 0;
    this.#updateButtons();
    this.#persist();
  }

  #chip(item: AttachmentView): HTMLElement {
    const remove = h('button', { class: 'chip-remove', type: 'button', title: `Remove ${item.label}`, 'aria-label': `Remove ${item.label}`, onclick: () => this.#remove(item) }, icon('close'));
    const media = item.imageUrl ? h('img', { class: 'chip-thumb', src: item.imageUrl, alt: '' }) : item.missing ? icon('warn') : icon('file');
    return h('div', { class: item.missing ? 'chip missing' : 'chip', title: item.missing ? `${item.label}: not found` : item.label }, media, h('span', { class: 'chip-label' }, item.label), remove);
  }

  #remove(item: AttachmentView): void {
    const { id } = this.#fields;
    if (!id) return;
    this.#attachments = this.#attachments.filter(other => other !== item);
    this.#renderChips();
    post({ type: 'removeAttachment', id, path: item.path, ...(item.startLine && item.endLine && { startLine: item.startLine, endLine: item.endLine }) });
  }

  #updateButtons(): void {
    const hasContent = this.#fields.body.trim().length > 0 || this.#attachments.length > 0;
    this.#park.disabled = !hasContent;
    this.#park.textContent = this.#fields.status === 'draft' ? 'Park' : 'Done editing';
    this.#discard.hidden = !this.#fields.id || this.#fields.status !== 'draft';
  }

  #setStatus(text: string): void {
    this.#status.textContent = text;
  }

  #readInputs(): void {
    const repositoryId = this.#repository.value;
    Object.assign(this.#fields, { title: this.#title.value, body: this.#body.value, model: this.#model.value, ...(repositoryId !== UNRESOLVED_REPOSITORY && { repositoryId }) });
  }

  #changed(): void {
    this.#readInputs();
    this.#updateButtons();
    this.#persist();
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#save();
    }, SAVE_DELAY_MS);
  }

  #payload() {
    const { id, title, body, model } = this.#fields;
    const repositoryId = this.#fields.repositoryId ?? (!id ? this.#currentRepositoryId ?? '' : undefined);
    return { ...(id && { id }), title, body, model, ...(repositoryId !== undefined && { repositoryId }) };
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Resolves to whether the text is safely stored. A failure keeps it in the composer. */
  #save(): Promise<boolean> {
    const save = this.#enqueue(async () => {
      const fields = this.#fields;
      const { id, body, title } = fields;
      if (!id && !body.trim() && !title.trim()) return true;
      let reply;
      try {
        reply = await request(requestId => ({ type: 'saveDraft', requestId, ...this.#payload() }));
      } catch (error) {
        if ((error as { code?: string }).code !== 'not_found') throw error;
        // It was deleted somewhere else. The text in front of the user still matters, so keep it as a new draft.
        fields.id = undefined;
        fields.status = 'draft';
        reply = await request(requestId => ({ type: 'saveDraft', requestId, ...this.#payload() }));
      }
      // The composer may have moved on to another prompt while this was saving.
      fields.id = reply.id;
      if (this.#fields !== fields) return true;
      this.#setStatus(fields.status === 'draft' ? 'Draft saved' : 'Saved');
      this.#updateButtons();
      this.#persist();
      return true;
    }).catch(error => {
      this.#setStatus(`Not saved: ${error.message}`);
      return false;
    });
    this.#lastSave = save;
    return save;
  }

  async #flush(): Promise<boolean> {
    for (;;) {
      if (this.#timer) {
        clearTimeout(this.#timer);
        this.#timer = undefined;
        if (!(await this.#save())) return false;
      }
      const queued = this.#queue;
      await queued;
      if (!(await this.#lastSave)) return false;
      if (!this.#timer && this.#queue === queued) return true;
    }
  }

  async #parkNow(): Promise<void> {
    this.#readInputs();
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!(await this.#save())) return;
    if (!(await this.#flush())) return;
    const { id, status } = this.#fields;
    if (!id) return;
    if (status === 'draft') post({ type: 'park', id });
    this.#reset();
    this.#setStatus(status === 'draft' ? 'Parked' : 'Saved');
    this.focus();
  }

  async #discardNow(): Promise<void> {
    await this.#flush();
    const { id } = this.#fields;
    if (id) post({ type: 'discardDraft', id });
    this.#reset();
  }

  #applyAttachmentReply(reply: { id: string; prompt?: PromptView }): void {
    this.#fields.id = reply.id;
    if (reply.prompt) this.#attachments = reply.prompt.attachments;
    this.#setStatus('Attached');
    this.#renderChips();
  }

  #pickFiles(): Promise<void> {
    this.#readInputs();
    return this.#enqueue(async () => {
      const reply = await request(requestId => ({ type: 'pickFiles', requestId, ...this.#payload() }));
      this.#applyAttachmentReply(reply);
    }).catch(error => this.#setStatus(error.message));
  }

  #onPaste(event: ClipboardEvent): void {
    const images = [...(event.clipboardData?.items ?? [])].filter(item => item.kind === 'file' && item.type.startsWith('image/'));
    if (images.length === 0) return;
    event.preventDefault();
    for (const item of images) {
      const file = item.getAsFile();
      if (file) void this.#addImage(file);
    }
  }

  #addImage(file: File): Promise<void> {
    this.#readInputs();
    this.#setStatus('Attaching…');
    return this.#enqueue(async () => {
      if (file.size > MAX_IMAGE_BYTES) throw new Error('That image is larger than the 25 MB limit.');
      const dataBase64 = await readBase64(file);
      const reply = await request(requestId => ({ type: 'addImage', requestId, ...this.#payload(), mime: file.type, dataBase64, ...(file.name && file.name !== 'image.png' && { name: file.name }) }));
      this.#applyAttachmentReply(reply);
    }).catch(error => this.#setStatus(error.message));
  }
}
