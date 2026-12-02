import { btn } from './database-dom.js';
import type { Block, CustomBlockType } from '@nobita/core';
import { createDatabaseData, createTableData, isCustomBlockType, safeImageSrc } from '@nobita/core';
import type { BlockHost } from './bridge.js';
import { DatabaseView, type DatabaseHost } from './database-view.js';
import { SimpleTableView } from './table-view.js';
import { el, domPointToOffset, nativeSelection } from './dom.js';
import { icon } from './icons.js';
import { renderInlineRuns } from './inline-dom.js';

const CODE_LANGUAGES = [
  'text',
  'typescript',
  'javascript',
  'tsx',
  'jsx',
  'json',
  'html',
  'css',
  'python',
  'go',
  'rust',
  'sql',
  'bash',
  'markdown',
  'yaml',
] as const;

const CALLOUT_TONES = [
  { value: 'info', label: 'Info' },
  { value: 'success', label: 'Success' },
  { value: 'warning', label: 'Warning' },
  { value: 'danger', label: 'Danger' },
] as const;

const gutterIcons = new Map<string, Node>();

function gutterButton(kind: 'add' | 'drag', label: string, title = label): HTMLButtonElement {
  const button = btn(`nb-gutter-btn nb-${kind}`, { ariaLabel: label, title });
  let template = gutterIcons.get(kind);
  if (!template) {
    button.innerHTML = kind === 'add' ? icon.plus : icon.drag;
    template = button.firstChild!;
    gutterIcons.set(kind, template.cloneNode(true));
  } else {
    button.append(template.cloneNode(true));
  }
  return button;
}

export interface BlockRenderContext {
  depth: number;
  index: number;
  /** 1-based ordinal for numbered lists, 0 otherwise. */
  number: number;
}

export type CustomBlockRenderer = (block: Readonly<Block>, readonly: boolean) => Node | string;

export interface BlockDisplayState {
  custom: Map<CustomBlockType, CustomBlockRenderer>;
  databases: Map<string, DatabaseView['localState']>;
  revealed: WeakSet<Block['props']>;
}

export class BlockView {
  readonly element: HTMLElement;
  readonly id: string;
  block: Block;

  #host: BlockHost;
  #row: HTMLElement;
  #marker: HTMLElement;
  #content: HTMLElement;
  #children: HTMLElement;
  #text: HTMLElement | null = null;
  #codeLang: HTMLSelectElement | null = null;
  #toneSelect: HTMLSelectElement | null = null;
  #pageLink: HTMLElement | null = null;
  #pageIcon: HTMLElement | null = null;
  #pageLabel: HTMLElement | null = null;
  #image: HTMLElement | null = null;
  #caption: HTMLElement | null = null;
  #database: DatabaseView | null = null;
  #table: SimpleTableView | null = null;
  #childViews = new Map<string, BlockView>();
  #context: BlockRenderContext | null = null;
  #markerKey = '';

  constructor(host: BlockHost, block: Block, context: BlockRenderContext, private display: BlockDisplayState) {
    this.#host = host;
    this.block = block;
    this.id = block.id;
    host.registerView(this);

    this.element = el('div', 'nb-block');
    this.element.dataset.blockId = block.id;

    this.#row = el('div', 'nb-row');

    const gutter = el('div', 'nb-gutter');
    gutter.contentEditable = 'false';
    gutter.append(
      gutterButton('add', host.t('Add block below')),
      gutterButton('drag', host.t('Drag to move, click for actions'), host.t('Drag to move · click for actions'))
    );

    this.#marker = el('div', 'nb-marker');
    this.#marker.contentEditable = 'false';
    this.#content = el('div', 'nb-content');

    this.#row.append(gutter, this.#marker, this.#content);
    this.#children = el('div', 'nb-children');
    this.element.append(this.#row, this.#children);

    this.update(block, context, true);
  }

  update(block: Block, context: BlockRenderContext, force = false): void {
    const previous = this.block;
    const contextChanged =
      !this.#context ||
      this.#context.depth !== context.depth ||
      this.#context.number !== context.number;
    if (!force && previous === block && !contextChanged) return;
    this.block = block;
    this.#context = context;

    const rebuild = force || previous.type !== block.type;
    if (rebuild) {
      this.#buildContent(block);
    }

    if (rebuild || contextChanged || previous.props.level !== block.props.level ||
        previous.props.checked !== block.props.checked || previous.props.tone !== block.props.tone ||
        previous.props.collapsed !== block.props.collapsed || (block.props.collapsed && previous.props !== block.props) || previous.props.align !== block.props.align) {
      this.element.dataset.type = block.type;
      this.element.dataset.depth = String(context.depth);
      if (block.type === 'heading') this.element.dataset.level = String(block.props.level ?? 1);
      else delete this.element.dataset.level;
      if (block.type === 'todo') this.element.dataset.checked = String(Boolean(block.props.checked));
      else delete this.element.dataset.checked;
      if (block.type === 'callout') this.element.dataset.tone = block.props.tone ?? 'info';
      else delete this.element.dataset.tone;
      if (block.props.collapsed && !this.display.revealed.has(block.props)) this.element.dataset.collapsed = 'true';
      else delete this.element.dataset.collapsed;

      if (block.props.align) this.#content.style.textAlign = block.props.align;
      else this.#content.style.removeProperty('text-align');
    }

    this.#renderMarker(context);

    if (block.type === 'database' && this.#database) {
      this.#database.update(block.props.database ?? createDatabaseData({ variant: 'database' }));
    }
    if (block.type === 'table' && this.#table) {
      this.#table.update(block.props.table ?? createTableData());
    }

    if (!rebuild && previous !== block && isCustomBlockType(block.type)) this.renderCustomBlock();

    if (this.#text) {
      if (rebuild || previous.text !== block.text) {
        this.#renderRuns();
      }
    }

    if (this.#codeLang) {
      this.#syncCodeLanguage(block.props.language ?? 'text');
    }
    if (this.#toneSelect) {
      this.#toneSelect.value = block.props.tone ?? 'info';
    }
    if (block.type === 'page' && this.#pageLink) {
      this.#syncPageLink(block);
    }

    if (block.type === 'image') {
      if (force || previous.props.src !== block.props.src) this.#buildImage(block);
      if (this.#caption && document.activeElement !== this.#caption) {
        const caption = block.props.caption ?? '';
        if (this.#caption.textContent !== caption) this.#caption.textContent = caption;
      }
    }

    if (force || previous.children !== block.children) {
      this.#syncChildren(block.children, context.depth + 1);
    }
  }

  renderCustomBlock(): void {
    const block = this.block;
    if (!isCustomBlockType(block.type)) return;
    const render = this.display.custom.get(block.type);
    const widget = el('div', 'nb-custom', block.type);
    widget.contentEditable = 'false';
    if (render) {
      try {
        widget.replaceChildren(render(block, this.#host.readonly));
      } catch {
        // Keep the type label when the host cannot render a newer payload.
      }
    }
    this.#content.replaceChildren(widget);
  }

  #buildContent(block: Block): void {
    this.#database?.destroy();
    this.#database = null;
    this.#table?.destroy();
    this.#table = null;
    this.#text = null;
    this.#codeLang = null;
    this.#toneSelect = null;
    this.#pageLink = null;
    this.#pageIcon = null;
    this.#pageLabel = null;
    this.#image = null;
    this.#caption = null;
    this.#content.replaceChildren();
    if (isCustomBlockType(block.type)) {
      this.renderCustomBlock();
      return;
    }

    if (block.type === 'page') {
      const link = el('div', 'nb-page-link');
      link.contentEditable = 'false';
      link.tabIndex = 0;
      link.setAttribute('role', 'link');
      const pageIcon = el('span', 'nb-page-icon');
      const label = el('span', 'nb-page-label');
      const arrow = el('span', 'nb-page-arrow');
      arrow.setAttribute('aria-hidden', 'true');
      arrow.textContent = '↗';
      link.append(pageIcon, label, arrow);
      link.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        this.#openPage();
      });
      link.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        event.stopPropagation();
        this.#openPage();
      });
      this.#pageLink = link;
      this.#pageIcon = pageIcon;
      this.#pageLabel = label;
      this.#content.append(link);
      this.#syncPageLink(block);
      return;
    }

    if (block.type === 'table') {
      const host = this.#host;
      const blockId = this.id;
      const view = new SimpleTableView(
        {
          t: host.t,
          get readonly() {
            return host.readonly;
          },
          resolvePage: pageId => host.pageInfo(pageId),
          commit: (data, options) => host.updateTable(blockId, data, options),
          undo: () => host.undoTable(),
          redo: () => host.redoTable(),
          focusAfterHistory: () => host.focusAfterTableHistory(blockId),
        },
        block.props.table ?? createTableData()
      );
      this.#table = view;
      this.#content.append(view.element);
      return;
    }

    if (block.type === 'database') {
      const host = this.#host;
      const blockId = this.id;
      const view = new DatabaseView(
        {
          t: host.t,
          get readonly() {
            return host.readonly;
          },
          get uploadImage() {
            return host.uploadImage;
          },
          sanitizeMediaUrl: (url, kind, notify) => host.sanitizeMediaUrl(url, kind, notify),
          resolvePage: pageId => host.pageInfo(pageId),
          databaseId: blockId,
          get pageId() { return host.doc.id; },
          resolveDatabase: (id,page) => host.resolveDatabase(id,page),
          databaseTargets: query => host.databaseTargets(query),
          observeDatabases: fn => host.observeDatabases(fn),
          commit: (data, options) => host.updateDatabase(blockId, data, options),
          undo: () => host.undoDatabase(),
          redo: () => host.redoDatabase(),
          focusAfter: () => host.focusAfterBlock(blockId),
        } satisfies DatabaseHost,
        block.props.database ?? createDatabaseData({ variant: 'database' }),
        this.display.databases.get(blockId)
      );
      this.display.databases.delete(blockId);
      this.#database = view;
      this.#content.append(view.element);
      return;
    }

    if (block.type === 'divider') {
      const line = el('div', 'nb-divider');
      line.contentEditable = 'false';
      this.#content.append(line);
      return;
    }

    if (block.type === 'image') {
      this.#image = document.createElement('div');
      this.#content.append(this.#image);
      this.#buildImage(block);
      return;
    }

    const text = el('div', 'nb-text');
    this.#text = text;
    this.#content.append(text);

    if (block.type === 'code') {
      const lang = el('select', 'nb-code-lang');
      lang.contentEditable = 'false';
      lang.disabled = this.#host.readonly;
      lang.setAttribute('aria-label', this.#host.t('Code language'));
      for (const language of CODE_LANGUAGES) {
        const option = document.createElement('option');
        option.value = language;
        option.textContent = language;
        lang.append(option);
      }
      lang.addEventListener('change', () => {
        this.#host.setCodeLanguage(this.id, lang.value);
      });
      this.#codeLang = lang;
      this.#content.append(lang);
      this.#syncCodeLanguage(block.props.language ?? 'text');
    }
    if (block.type === 'callout') {
      const tone = el('select', 'nb-callout-tone');
      tone.contentEditable = 'false';
      tone.disabled = this.#host.readonly;
      tone.setAttribute('aria-label', this.#host.t('Callout tone'));
      for (const item of CALLOUT_TONES) {
        const option = document.createElement('option');
        option.value = item.value;
        option.textContent = this.#host.t(item.label);
        tone.append(option);
      }
      tone.value = block.props.tone ?? 'info';
      tone.addEventListener('change', () => {
        this.#host.setCalloutTone(this.id, tone.value as 'info' | 'success' | 'warning' | 'danger');
      });
      this.#toneSelect = tone;
      this.#content.append(tone);
    }
  }

  #renderRuns(): void {
    const text = this.#text;
    if (!text) return;
    renderInlineRuns(text, this.block.text, pageId => this.#host.pageInfo(pageId));
  }

  #openPage(): void {
    const pageId = this.block.props.pageId;
    if (!pageId) return;
    this.#host.setFocusedBlock(this.id);
    this.#host.openPage(pageId);
  }

  #syncPageLink(block: Block): void {
    if (!this.#pageLink || !this.#pageIcon || !this.#pageLabel) return;
    const pageId = block.props.pageId ?? '';
    const info = pageId ? this.#host.pageInfo(pageId) : null;
    const title =
      (info?.title ?? block.props.pageTitle ?? '').trim() ||
      (pageId ? this.#host.t('Untitled page') : this.#host.t('Missing page'));
    const pageIcon = info?.icon ?? block.props.pageIcon;
    if (pageIcon) this.#pageIcon.textContent = pageIcon;
    else this.#pageIcon.innerHTML = icon.page;
    this.#pageLabel.textContent = title;
    this.#pageLink.dataset.pageId = pageId;
    this.#pageLink.dataset.missing = String(!pageId);
    this.#pageLink.title = pageId ? title : this.#host.t('Missing page link');
    this.#pageLink.setAttribute(
      'aria-label',
      pageId ? this.#host.t('Open page: {name}', title) : this.#host.t('Missing page link')
    );
  }

  refreshPageLink(): void {
    if (this.block.type === 'page') {
      this.#syncPageLink(this.block);
    }
  }

  focusPageLink(): void {
    this.#pageLink?.focus();
  }

  #syncCodeLanguage(language: string): void {
    const select = this.#codeLang;
    if (!select) return;
    if (
      !Array.from(select.options).some(option => option.value === language)
    ) {
      const option = document.createElement('option');
      option.value = language;
      option.textContent = language;
      select.append(option);
    }
    select.value = language;
  }

  #renderMarker(context: BlockRenderContext): void {
    const block = this.block;
    const number = context.number;
    const key = [
      block.type,
      block.props.checked ? '1' : '0',
      number,
      block.children.length,
      block.type === 'callout' ? (block.props.tone ?? 'info') : '',
    ].join('|');
    if (key === this.#markerKey) return;
    this.#markerKey = key;
    this.#marker.replaceChildren();
    this.#marker.style.display = '';

    switch (block.type) {
      case 'bulleted': {
        const bullet = document.createElement('span');
        bullet.className = block.children.length > 0 ? 'nb-bullet nb-bullet-open' : 'nb-bullet';
        this.#marker.append(bullet);
        break;
      }
      case 'numbered': {
        const number = el('span', 'nb-number');
        number.textContent = String(context.number);
        this.#marker.append(number);
        break;
      }      case 'todo': {
        const box = btn('nb-checkbox');
        box.setAttribute('role', 'checkbox');
        box.setAttribute('aria-checked', String(Boolean(block.props.checked)));
        box.setAttribute('aria-label', block.props.checked ? this.#host.t('Mark as not done') : this.#host.t('Mark as done'));
        box.innerHTML = icon.check;
        box.addEventListener('mousedown', event => event.preventDefault());
        box.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          this.#host.toggleTodo(this.id);
        });
        this.#marker.append(box);
        break;
      }
      case 'callout':
        this.#marker.innerHTML = icon.callout;
        break;
      default:
        this.#marker.style.display = 'none';
        break;
    }
  }

  #buildImage(block: Block): void {
    if (!this.#image) return;
    this.#image.replaceChildren();
    this.#caption = null;
    const rawSrc = block.props.src ?? '';
    const src = rawSrc ? this.#host.sanitizeMediaUrl(rawSrc, 'image', false) ?? '' : '';
    if (!src) {
      const wrap = el('div', 'nb-image-placeholder');
      wrap.contentEditable = 'false';
      const row = el('div', 'nb-image-placeholder-row');
      const input = el('input', 'nb-image-input');
      input.type = 'url';
      input.placeholder = this.#host.t('Paste an image URL…');
      input.setAttribute('aria-label', this.#host.t('Image URL'));
      const button = el('button', 'nb-link-apply');
      button.type = 'button';
      button.textContent = this.#host.t('Add image');
      const commit = (): void => {
        const value = input.value.trim();
        if (!value) return;
        this.#host.setImage(this.id, { src: value });
      };
      button.addEventListener('click', event => {
        event.preventDefault();
        commit();
      });
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commit();
        }
      });
      input.addEventListener('mousedown', event => event.stopPropagation());
      row.append(input, button);
      const hint = el('div', 'nb-image-hint');
      hint.textContent = this.#host.t('Use a direct image link (https://…/photo.jpg).');
      wrap.append(row, hint);
      this.#image.append(wrap);
      return;
    }

    const img = el('img', 'nb-image');
    img.src = safeImageSrc(src) ?? '';
    img.alt = block.props.alt ?? '';
    img.loading = 'lazy';
    img.draggable = false;
    img.contentEditable = 'false';
    img.addEventListener(
      'error',
      () => {
        img.alt = this.#host.t('Image failed to load');
      },
      { once: true }
    );

    const caption = el('div', 'nb-caption');
    caption.contentEditable = this.#host.readonly ? 'false' : 'true';
    caption.dataset.placeholder = this.#host.t('Write a caption…');
    caption.spellcheck = true;
    caption.textContent = block.props.caption ?? '';
    caption.addEventListener('blur', () => {
      const value = caption.textContent ?? '';
      if (value !== (this.block.props.caption ?? '')) {
        this.#host.setImage(this.id, { caption: value });
      }
    });
    caption.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        caption.blur();
      }
    });
    caption.addEventListener('paste', event => {
      event.preventDefault();
      const text = event.clipboardData?.getData('text/plain') ?? '';
      document.execCommand('insertText', false, text.replace(/\r?\n/gu, ' '));
    });
    this.#caption = caption;
    this.#image.append(img, caption);
  }

  #syncChildren(blocks: readonly Block[], depth: number): void {
    if (blocks.length === 0 && this.#childViews.size === 0) return;
    if (this.#childViews.size > 0) {
      const ids = new Set(blocks.map(block => block.id));
      for (const [id, view] of this.#childViews) {
        if (ids.has(id)) continue;
        view.destroy();
        this.#childViews.delete(id);
      }
    }

    let cursor = this.#children.firstChild;
    let number = 0;
    blocks.forEach((block, index) => {
      number = block.type === 'numbered' ? number + 1 : 0;
      let view = this.#childViews.get(block.id);
      if (!view) {
        view = new BlockView(this.#host, block, {
          depth,
          index,
          number,
        }, this.display);
        this.#childViews.set(block.id, view);
      }
      if (view.element === cursor) {
        cursor = cursor.nextSibling;
      } else {
        this.#children.insertBefore(view.element, cursor);
      }
      view.update(block, { depth, index, number });
    });
  }

  get textElement(): HTMLElement | null {
    return this.#text;
  }

  setPlaceholder(value: string): void {
    if (this.#text && (this.#text.dataset.placeholder ?? '') !== value) {
      this.#text.dataset.placeholder = value;
    }
  }

  focusTable(): void {
    this.#table?.focusFirstCell();
  }

  focusImageInput(): void {
    const input = this.#image?.querySelector<HTMLInputElement>('input.nb-image-input');
    input?.focus();
  }

  focusImageCaption(): void {
    this.#caption?.focus();
  }

  focusDatabase(): void {
    this.#database?.focusFirstCell();
  }

  setReadonly(readonly: boolean): void {
    this.renderCustomBlock();
    this.#table?.setReadonly(readonly);
    if (this.#codeLang) this.#codeLang.disabled = readonly;
    if (this.#toneSelect) this.#toneSelect.disabled = readonly;
    if (this.#caption) this.#caption.contentEditable = readonly ? 'false' : 'true';
    this.#database?.setReadonly(readonly);
    for (const view of this.#childViews.values()) view.setReadonly(readonly);
  }

  caretOffset(): number {
    const text = this.#text;
    if (!text) return 0;
    const selection = nativeSelection(this.element.getRootNode() as ShadowRoot);
    if (!selection || selection.rangeCount === 0) return 0;
    const range = selection.getRangeAt(0);
    if (!text.contains(range.startContainer)) return 0;
    return domPointToOffset(text, range.startContainer, range.startOffset);
  }

  destroy(evicted = false): void {
    if (evicted && this.#database) this.display.databases.set(this.id, this.#database.localState);
    this.#database?.destroy();
    this.#database = null;
    this.#table?.destroy();
    this.#table = null;
    for (const view of this.#childViews.values()) view.destroy(evicted);
    this.#childViews.clear();
    this.#host.unregisterView(this.id);
    this.element.remove();
  }
}
