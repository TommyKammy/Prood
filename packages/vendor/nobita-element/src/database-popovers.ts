import type { Translate } from './dictionary.js';
import {
  clearDatabaseColumnCells,
  DatabaseEvalContext,
  DATABASE_STAT_LABELS,
  DATABASE_STAT_TYPES,
  createId,
  databaseTitleColumn,
  compatibleReverse,
  databaseCellText,
  formulaNames,
  type DatabaseTarget,
  databaseFilterGroup,
  databaseSorts,
  databaseStatValue,
  databaseViewColumnStates,
  groupedDatabaseRows,
  safeHref,
  safeImageSrc,
} from '@nobita/core';
import type {
  DatabaseCell,
  DatabaseColumn,
  DatabaseColumnType,
  DatabaseData,
  DatabaseFile,
  DatabaseFilter,
  DatabaseFilterGroup,
  DatabaseFilterOperator,
  DatabaseRow,
  DatabaseStatType,
  DatabaseView as DatabaseViewConfig,
  DatabaseViewColumn,
} from '@nobita/core';
import { openAnchoredPopover, type FloatingAnchor } from './floating.js';
import { icon } from './icons.js';
import {
  COLUMN_TYPES,
  FILTER_LABELS,
  btn,
  defaultFilterForColumn,
  defaultFilterOperator,
  el,
  filterOperators,
  iconBtn,
  popTitle,
  selectEl,
  isComputedColumn,
} from './database-dom.js';
import type { DatabaseHost, DatabaseImageUploader } from './database-view.js';
import type { MediaUrlKind } from './media-policy.js';

export interface DatabasePopoversContext {
  readonly t: Translate;
  rootElement: HTMLElement;
  host: Pick<DatabaseHost, 'databaseId' | 'pageId' | 'resolveDatabase' | 'databaseTargets'>;
  getEventsSignal(): AbortSignal;
  getReadonly(): boolean;
  getUploadImage(): DatabaseImageUploader | undefined;
  sanitizeMediaUrl(url: string | undefined, kind: MediaUrlKind, notify?: boolean): string | null;
  getData(): DatabaseData;
  activeView(): DatabaseViewConfig & { id: string; name: string };
  views(): (DatabaseViewConfig & { id: string; name: string })[];
  columnStates(view?: DatabaseViewConfig): ReturnType<typeof databaseViewColumnStates>;
  viewColumns(view?: DatabaseViewConfig): DatabaseViewColumn[];
  titleColumn(view?: DatabaseViewConfig): DatabaseColumn | undefined;
  groupsFor(view: DatabaseViewConfig): ReturnType<typeof groupedDatabaseRows>;
  commit(data: DatabaseData, options?: { mergeKey?: string }): void;
  updateActiveView(patch: Partial<DatabaseViewConfig>): void;
  patchViewColumn(
    columnId: string,
    patch: Partial<DatabaseViewColumn>,
    options?: { move?: -1 | 1 }
  ): void;
  setFilterTree(filter: DatabaseFilterGroup): void;
  setGroupProperty(key: string, patch: { hide?: boolean; collapsed?: boolean }): void;
  commitCell(rowId: string, columnId: string, cell: DatabaseCell, mergeKey?: string): void;
  addView(type: 'table' | 'board'): void;
  moveView(direction: 1 | -1): void;
  moveGroup(key: string, direction: 1 | -1): void;
  moveColumn(columnId: string, direction: 1 | -1): void;
  duplicateColumn(columnId: string): void;
  deleteColumn(columnId: string): void;
  insertColumn(anchorId: string, after: boolean): void;
  commitColumnFields(
    columnId: string,
    name: string,
    type: DatabaseColumnType,
    optionsText: string,
    extra?: (columns: DatabaseColumn[]) => DatabaseColumn[]
  ): void;
  addColumnOfType(type: DatabaseColumnType, openSettings?: boolean): void;
  addFilterForColumn(columnId: string): void;
  defaultGroupColumn(): string | undefined;
  insertRow(anchorId: string | null, after: boolean): void;
  duplicateRow(rowId: string): void;
  deleteRow(rowId: string): void;
  openDetailPanel(rowId: string): void;
}

/** Manages floating popovers for views, queries, columns, rows, and cell pickers. */
export class DatabasePopoversController {
  #ctx: DatabasePopoversContext;
  #popoverCleanup: (() => void) | null = null;

  constructor(ctx: DatabasePopoversContext) {
    this.#ctx = ctx;
  }

  showPopover(anchor: HTMLElement | FloatingAnchor, content: HTMLElement): void {
    this.closePopover();
    const { element, cleanup } = openAnchoredPopover({
      host: this.#ctx.rootElement,
      anchor,
      content,
      className: 'nb-db-popover',
      onDismiss: () => this.closePopover(),
      place: { align: 'start', side: 'below', gap: 6, margin: 10 },
      dismiss: { pointerTarget: document, scroll: true, dismissOnInsideScroll: true },
    });
    this.#popoverCleanup = () => {
      cleanup();
      element.remove();
    };
  }

  closePopover(): void {
    const cleanup = this.#popoverCleanup;
    this.#popoverCleanup = null;
    cleanup?.();
  }

  destroy(): void {
    this.closePopover();
  }

  #openMenuPopover(
    anchor: HTMLElement | FloatingAnchor,
    title: string,
    items: ReadonlyArray<{ label: string; action: () => void; danger?: boolean }>
  ): HTMLElement {
    const content = el('div');
    content.append(popTitle(this.#ctx.t(title)));
    const actions = el('div', 'nb-db-pop-actions');
    for (const item of items) {
      const button = btn(item.danger ? 'danger' : undefined, { text: this.#ctx.t(item.label) });
      button.addEventListener('click', () => {
        this.closePopover();
        item.action();
      });
      actions.append(button);
    }
    content.append(actions);
    this.showPopover(anchor, content);
    return actions;
  }

  #cellContext(
    columnId: string,
    rowId: string
  ): { data: DatabaseData; column: DatabaseColumn; row: DatabaseRow } | null {
    if (this.#ctx.getReadonly()) return null;
    const data = this.#ctx.getData();
    const column = data.columns.find(item => item.id === columnId);
    const row = data.rows.find(item => item.id === rowId);
    return column && row ? { data, column, row } : null;
  }

  openAddViewMenu(anchor: HTMLElement): void {
    this.#openMenuPopover(
      anchor,
      'Add view',
      (['table', 'board'] as const).map(type => ({
        label: type === 'board' ? 'Board view' : 'Table view',
        action: () => this.#ctx.addView(type),
      }))
    );
  }

  openViewMenu(anchor: HTMLElement): void {
    if (this.#ctx.getReadonly()) return;
    const data = this.#ctx.getData();
    const signal = this.#ctx.getEventsSignal();
    const view = this.#ctx.activeView();
    const content = el('div', 'nb-db-view-menu');
    content.append(popTitle(this.#ctx.t('View settings')));
    const name = el('input', 'nb-db-view-name');
    name.value = view.name;
    name.placeholder = this.#ctx.t('View name');
    name.setAttribute('aria-label', this.#ctx.t('View name'));
    name.addEventListener('change', () => {
      const value = name.value.trim();
      if (value && value !== view.name) this.#ctx.updateActiveView({ name: value });
    }, { signal });
    content.append(name);

    const layout = el('div', 'nb-db-view-layout');
    const label = el('span', undefined, this.#ctx.t('Layout'));
    const buttons = el('div');
    for (const type of ['table', 'board'] as const) {
      const button = btn('nb-db-view-layout-btn', {
        html: type === 'table' ? icon.table : icon.database,
        label: type === 'table' ? this.#ctx.t('Table') : this.#ctx.t('Board'),
        dataset: { active: String(view.type === type) },
      });
      button.addEventListener('click', () => {
        if (view.type === type) return;
        this.closePopover();
        const groupBy =
          type === 'board' && !view.groupBy
            ? this.#ctx.defaultGroupColumn()
            : undefined;
        this.#ctx.updateActiveView({
          type,
          ...(groupBy ? { groupBy } : {}),
        });
      }, { signal });
      buttons.append(button);
    }
    layout.append(label, buttons);
    content.append(layout);

    if (view.type === 'board') {
      const imageColumns = data.columns.filter(column => column.type === 'image');
      const coverField = el('label', 'nb-db-field nb-db-cover-setting');
      coverField.append(el('span', undefined, this.#ctx.t('Card cover')));
      const coverSelect = selectEl(this.#ctx.t('Card cover'), [
        { value: '', label: this.#ctx.t('None'), selected: !view.coverColumnId },
        ...imageColumns.map(column => ({
          value: column.id,
          label: column.name,
          selected: view.coverColumnId === column.id,
        })),
      ]);
      coverSelect.disabled = imageColumns.length === 0;
      coverSelect.addEventListener(
        'change',
        () => {
          this.#ctx.updateActiveView({ coverColumnId: coverSelect.value || null });
          this.closePopover();
        },
        { signal }
      );
      coverField.append(coverSelect);
      if (imageColumns.length === 0) {
        coverField.append(
          el('span', 'nb-db-cover-hint', this.#ctx.t('Add an Image column to show covers'))
        );
      }
      content.append(coverField);
    }

    const actions = el('div', 'nb-db-pop-actions');
    const add = (text: string, action: () => void, danger = false): void => {
      const button = btn(danger ? 'danger' : undefined, { text });
      button.addEventListener('click', () => {
        this.closePopover();
        action();
      });
      actions.append(button);
    };
    const propertyCount = this.#ctx.columnStates(view).filter(item => !item.hide).length;
    add(this.#ctx.t('Properties ({count} shown)', propertyCount), () => this.openViewProperties(anchor));
    add(this.#ctx.t('Filter'), () => this.openFilterPopover(anchor));
    add(
      `${this.#ctx.t('Sort')}${databaseSorts(view).length > 0 ? ` (${databaseSorts(view).length})` : ''}`,
      () => this.openSortPopover(anchor)
    );
    add(
      `${this.#ctx.t('Group')}${view.groupBy ? `: ${data.columns.find(column => column.id === view.groupBy)?.name ?? ''}` : ''}`,
      () => this.openGroupPopover(anchor)
    );
    add(this.#ctx.t('Rename view'), () => this.openRenameView(anchor));
    add(this.#ctx.t('Duplicate view'), () => {
      const views = this.#ctx.views();
      if (views.length >= 100) return;
      const active = this.#ctx.activeView();
      const index = views.findIndex(item => item.id === active.id);
      const copy = {
        ...(JSON.parse(JSON.stringify(active)) as typeof active),
        id: createId('v'),
        name: `${active.name} copy`,
      };
      const next = [...views];
      next.splice(index + 1, 0, copy);
      const { view: _legacyView, sort: _legacySort, ...rest } = data;
      this.#ctx.commit({ ...rest, views: next, activeViewId: copy.id });
    });
    const views = this.#ctx.views();
    const index = views.findIndex(item => item.id === view.id);
    if (index > 0) add(this.#ctx.t('Move view left'), () => this.#ctx.moveView(-1));
    if (index >= 0 && index < views.length - 1) {
      add(this.#ctx.t('Move view right'), () => this.#ctx.moveView(1));
    }
    if (views.length > 1) {
      add(this.#ctx.t('Delete view'), () => {
        const active = this.#ctx.activeView();
        const remaining = this.#ctx.views().filter(item => item.id !== active.id);
        const { view: _legacyView, sort: _legacySort, ...rest } = this.#ctx.getData();
        const nextActive = remaining[0]?.id;
        this.#ctx.commit({
          ...rest,
          views: remaining,
          ...(nextActive ? { activeViewId: nextActive } : {}),
        });
      }, true);
    }
    content.append(actions);
    this.showPopover(anchor, content);
    name.focus();
    name.select();
  }

  #orderRow(
    rowClass: string,
    nameClass: string,
    label: string,
    count: number | undefined,
    subject: string,
    kind: string,
    hidden: boolean,
    first: boolean,
    last: boolean,
    onMove: (direction: -1 | 1) => void,
    onToggle: () => void,
    signal: AbortSignal
  ): HTMLElement {
    const row = el('div', rowClass);
    row.append(el('span', nameClass, label));
    if (count !== undefined) {
      row.append(el('span', 'nb-db-group-count', String(count)));
    }
    const up = iconBtn('nb-db-property-move', icon.arrowUp, this.#ctx.t('Move {name} up', subject), {
      title: kind ? this.#ctx.t('Move {name} up', kind) : this.#ctx.t('Move up'),
      disabled: first,
    });
    up.addEventListener('click', () => onMove(-1), { signal });
    const down = iconBtn('nb-db-property-move', icon.arrowDown, this.#ctx.t('Move {name} down', subject), {
      title: kind ? this.#ctx.t('Move {name} down', kind) : this.#ctx.t('Move down'),
      disabled: last,
    });
    down.addEventListener('click', () => onMove(1), { signal });
    const toggleLabel = this.#ctx.t(hidden ? 'Show {name}' : 'Hide {name}', kind ? subject : this.#ctx.t('property'));
    const toggle = iconBtn(
      'nb-db-property-eye',
      hidden ? icon.expand : icon.checkboxSquare,
      toggleLabel,
      {
        ...(kind ? { title: this.#ctx.t(hidden ? 'Show {name}' : 'Hide {name}', kind) } : {}),
        dataset: { hidden: String(hidden) },
      }
    );
    toggle.addEventListener('click', onToggle, { signal });
    row.append(up, down, toggle);
    return row;
  }

  openViewProperties(anchor: HTMLElement): void {
    const signal = this.#ctx.getEventsSignal();
    const view = this.#ctx.activeView();
    const content = el('div', 'nb-db-view-properties');
    content.append(popTitle(this.#ctx.t('Properties')));
    const states = this.#ctx.columnStates(view);
    const bulk = el('div', 'nb-db-properties-bulk');
    const showAll = btn(undefined, { text: this.#ctx.t('Show all') });
    showAll.addEventListener('click', () => {
      this.closePopover();
      this.#ctx.updateActiveView({
        columns: this.#ctx.viewColumns(view).map(column => ({ ...column, hide: false })),
        hiddenColumns: [],
      });
    }, { signal });
    const hideAll = btn(undefined, { text: this.#ctx.t('Hide all') });
    hideAll.addEventListener('click', () => {
      this.closePopover();
      const titleId = this.#ctx.titleColumn(view)?.id;
      const columns = this.#ctx.viewColumns(view).map(column => ({
        ...column,
        hide: column.id !== titleId,
      }));
      this.#ctx.updateActiveView({
        columns,
        hiddenColumns: columns.filter(column => column.hide).map(column => column.id),
      });
    }, { signal });
    bulk.append(showAll, hideAll);
    content.append(bulk);
    const list = el('div', 'nb-db-column-list');
    states.forEach((state, index) => {
      list.append(
        this.#orderRow(
          'nb-db-property-row',
          'nb-db-property-name',
          state.column.name,
          undefined,
          state.column.name,
          '',
          state.hide,
          index === 0,
          index === states.length - 1,
          direction => {
            this.closePopover();
            this.#ctx.patchViewColumn(state.column.id, {}, { move: direction });
          },
          () => {
            this.closePopover();
            this.#ctx.patchViewColumn(state.column.id, { hide: !state.hide });
          },
          signal
        )
      );
    });
    content.append(list);
    this.showPopover(anchor, content);
  }

  openRenameView(anchor: HTMLElement): void {
    const view = this.#ctx.activeView();
    const content = el('div');
    const field = el('label', 'nb-db-field');
    const input = el('input');
    input.value = view.name;
    field.append(el('span', undefined, this.#ctx.t('Name')), input);
    const actions = el('div', 'nb-db-pop-actions');
    const apply = btn(undefined, { text: this.#ctx.t('Done') });
    apply.addEventListener('click', () => {
      const name = input.value.trim();
      if (name) this.#ctx.updateActiveView({ name });
      this.closePopover();
    });
    actions.append(apply);
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      apply.click();
    });
    content.append(popTitle(this.#ctx.t('Rename view')), field, actions);
    this.showPopover(anchor, content);
    input.focus();
    input.select();
  }

  openSortPopover(anchor: HTMLElement): void {
    const data = this.#ctx.getData();
    const view = this.#ctx.activeView();
    const draft = (view.sorts ?? (view.sort ? [view.sort] : [])).map(sort => ({ ...sort }));
    const content = el('div', 'nb-db-sort-popover');
    const list = el('div', 'nb-db-filter-list');
    const render = (): void => {
      list.replaceChildren();
      if (draft.length === 0) {
        list.append(el('div', 'nb-db-filter-empty', this.#ctx.t('No sort keys.')));
      }
      draft.forEach((sort, index) => {
        const row = el('div', 'nb-db-filter-row');
        const column = selectEl(
          this.#ctx.t('Sort column'),
          data.columns.map(item => ({
            value: item.id,
            label: item.name,
            selected: item.id === sort.columnId,
          }))
        );
        column.addEventListener('change', () => {
          sort.columnId = column.value;
        });
        const direction = selectEl(this.#ctx.t('Sort direction'), [
          { value: 'asc', label: this.#ctx.t('Ascending'), selected: sort.direction === 'asc' },
          { value: 'desc', label: this.#ctx.t('Descending'), selected: sort.direction === 'desc' },
        ]);
        direction.addEventListener('change', () => {
          sort.direction = direction.value === 'desc' ? 'desc' : 'asc';
        });
        const remove = iconBtn('nb-db-filter-remove', icon.x, this.#ctx.t('Remove sort'));
        remove.addEventListener('click', () => {
          draft.splice(index, 1);
          render();
        });
        row.append(column, direction, remove);
        list.append(row);
      });
    };
    const footer = el('div', 'nb-db-pop-actions');
    const add = btn(undefined, { text: this.#ctx.t('+ Add sort') });
    add.addEventListener('click', () => {
      const first = data.columns[0];
      if (!first) return;
      draft.push({ columnId: first.id, direction: 'asc' });
      render();
    });
    const clear = btn(undefined, { text: this.#ctx.t('Clear') });
    clear.addEventListener('click', () => {
      draft.length = 0;
      render();
    });
    const apply = btn(undefined, { text: this.#ctx.t('Apply') });
    apply.addEventListener('click', () => {
      this.#ctx.updateActiveView({
        sorts: draft.filter(sort => data.columns.some(column => column.id === sort.columnId)),
        sort: null,
      });
      this.closePopover();
    });
    footer.append(add, clear, apply);
    content.append(popTitle(this.#ctx.t('Sort')), list, footer);
    render();
    this.showPopover(anchor, content);
  }

  openStatPopover(
    columnId: string,
    anchor: HTMLElement,
    rows: readonly DatabaseRow[]
  ): void {
    const column = this.#ctx.getData().columns.find(item => item.id === columnId);
    if (!column) return;
    const content = el('div');
    content.append(popTitle(this.#ctx.t('Calculate {name}', column.name)));
    const list = el('div', 'nb-db-stat-list');
    const current = this.#ctx.columnStates().find(item => item.column.id === columnId)?.stat;
    const add = (label: string, type: DatabaseStatType | null): void => {
      const button = btn('nb-db-stat-option', {
        text: type ? `${label} (${databaseStatValue(rows, column, type)})` : this.#ctx.t('None'),
        dataset: { active: String((current ?? null) === type) },
      });
      button.addEventListener('click', () => {
        const view = this.#ctx.activeView();
        const stats = { ...(view.stats ?? {}) };
        if (type) stats[columnId] = type;
        else delete stats[columnId];
        const columns = this.#ctx.viewColumns(view).map(item => {
          if (item.id !== columnId) return item;
          const next = { ...item };
          if (type) next.stat = type;
          else delete next.stat;
          return next;
        });
        this.#ctx.updateActiveView({ stats, columns });
        this.closePopover();
      });
      list.append(button);
    };
    add(this.#ctx.t('None'), null);
    const available =
      column.type === 'number' || column.type === 'progress'
        ? DATABASE_STAT_TYPES
        : DATABASE_STAT_TYPES.filter(
            type =>
              type === 'count' ||
              type === 'countValues' ||
              type === 'countUnique' ||
              type === 'countEmpty' ||
              type === 'countNotEmpty'
          );
    for (const type of available) {
      add(this.#ctx.t(DATABASE_STAT_LABELS[type]), type);
    }
    content.append(list);
    this.showPopover(anchor, content);
  }

  openFilterPopover(anchor: HTMLElement | FloatingAnchor): void {
    const data = this.#ctx.getData();
    const view = this.#ctx.activeView();
    const root = JSON.parse(
      JSON.stringify(databaseFilterGroup(view))
    ) as DatabaseFilterGroup;
    const content = el('div', 'nb-db-filter-popover');
    content.append(popTitle(this.#ctx.t('Filters')));
    const modeRow = el('label', 'nb-db-field');
    const modeSelect = selectEl(this.#ctx.t('Filter mode'), [
      { value: 'and', label: this.#ctx.t('All filters'), selected: root.op === 'and' },
      { value: 'or', label: this.#ctx.t('Any filter'), selected: root.op === 'or' },
    ]);
    modeSelect.addEventListener('change', () => {
      root.op = modeSelect.value === 'or' ? 'or' : 'and';
    });
    modeRow.append(el('span', undefined, this.#ctx.t('Match')), modeSelect);
    content.append(modeRow);

    const list = el('div', 'nb-db-filter-list');
    content.append(list);

    const render = (): void => {
      list.replaceChildren();
      this.#renderFilterGroup(root, list, 0, undefined, render);
      if (root.conditions.length === 0) {
        list.append(el('div', 'nb-db-filter-empty', this.#ctx.t('No filters. Showing all rows.')));
      }
    };
    const footer = el('div', 'nb-db-pop-actions');
    const add = btn(undefined, { text: this.#ctx.t('+ Add filter') });
    add.addEventListener('click', () => {
      const first = data.columns[0];
      if (!first) return;
      root.conditions.push(defaultFilterForColumn(first));
      render();
    });
    const addGroup = btn(undefined, { text: this.#ctx.t('+ Add group') });
    addGroup.addEventListener('click', () => {
      root.conditions.push({ type: 'group', op: 'and', conditions: [] });
      render();
    });
    const clear = btn(undefined, { text: this.#ctx.t('Clear all') });
    clear.addEventListener('click', () => {
      root.conditions = [];
      render();
    });
    const apply = btn(undefined, { text: this.#ctx.t('Apply') });
    apply.addEventListener('click', () => {
      root.op = modeSelect.value === 'or' ? 'or' : 'and';
      this.#ctx.setFilterTree(root);
      this.closePopover();
    });
    footer.append(add, addGroup, clear, apply);
    content.append(footer);
    render();
    this.showPopover(anchor, content);
  }

  #renderFilterCondition(
    filter: DatabaseFilter,
    parent: DatabaseFilterGroup,
    render: () => void
  ): HTMLElement {
    const columns = this.#ctx.getData().columns;
    const column = columns.find(item => item.id === filter.columnId);
    const row = el('div', 'nb-db-filter-row');
    if (!column) {
      row.textContent = this.#ctx.t('This filter references a deleted column.');
      const remove = iconBtn('nb-db-filter-remove', icon.x, this.#ctx.t('Remove filter'));
      remove.addEventListener('click', () => {
        parent.conditions = parent.conditions.filter(item => item !== filter);
        render();
      });
      row.append(remove);
      return row;
    }
    const columnSelect = selectEl(
      this.#ctx.t('Filter column'),
      columns.map(item => ({
        value: item.id,
        label: item.name,
        selected: item.id === filter.columnId,
      }))
    );
    columnSelect.addEventListener('change', () => {
      const next = columns.find(item => item.id === columnSelect.value);
      if (!next) return;
      filter.columnId = next.id;
      filter.operator = defaultFilterOperator(next.type);
      filter.value = next.type === 'checkbox' ? 'true' : '';
      render();
    });

    const operators = filterOperators(column.type);
    if (!operators.includes(filter.operator)) operators.unshift(filter.operator);
    const operatorSelect = selectEl(
      this.#ctx.t('Filter operator'),
      operators.map(value => ({
        value,
        label: this.#ctx.t(FILTER_LABELS[value]),
        selected: filter.operator === value,
      }))
    );
    operatorSelect.addEventListener('change', () => {
      filter.operator = operatorSelect.value as DatabaseFilterOperator;
      render();
    });
    row.append(columnSelect, operatorSelect);

    const needsValue =
      filter.operator !== 'isEmpty' &&
      filter.operator !== 'isNotEmpty' &&
      filter.operator !== 'isChecked' &&
      filter.operator !== 'isUnchecked';
    if (needsValue) {
      if (column.type === 'select') {
        const select = selectEl(this.#ctx.t('Filter value'), [
          { value: '', label: this.#ctx.t('Choose…') },
          ...(column.options ?? []).map(optionValue => ({
            value: optionValue,
            label: optionValue,
            selected: filter.value === optionValue,
          })),
        ]);
        select.addEventListener('change', () => {
          filter.value = select.value;
        });
        row.append(select);
      } else if (column.type === 'checkbox') {
        const select = selectEl(this.#ctx.t('Filter value'), [
          {
            value: 'true',
            label: this.#ctx.t('Checked'),
            selected: (filter.value ?? 'true') === 'true',
          },
          {
            value: 'false',
            label: this.#ctx.t('Unchecked'),
            selected: (filter.value ?? 'true') === 'false',
          },
        ]);
        select.addEventListener('change', () => {
          filter.value = select.value;
        });
        row.append(select);
      } else {
        const input = el('input');
        if (column.type === 'number') input.type = 'number';
        else if (column.type === 'date') input.type = 'date';
        else input.placeholder = column.type === 'multi-select' ? this.#ctx.t('Option, Option') : this.#ctx.t('Value');
        input.value = filter.value ?? '';
        input.setAttribute('aria-label', this.#ctx.t('Filter value'));
        input.addEventListener('input', () => {
          filter.value = input.value;
        });
        row.append(input);
      }
    }
    const remove = iconBtn('nb-db-filter-remove', icon.x, this.#ctx.t('Remove filter'));
    remove.addEventListener('click', () => {
      parent.conditions = parent.conditions.filter(item => item !== filter);
      render();
    });
    row.append(remove);
    return row;
  }

  #renderFilterGroup(
    group: DatabaseFilterGroup,
    parent: HTMLElement,
    depth: number,
    parentGroup: DatabaseFilterGroup | undefined,
    render: () => void
  ): void {
    const columns = this.#ctx.getData().columns;
    const box = el('div', depth === 0 ? 'nb-db-filter-root-group' : 'nb-db-filter-group');
    if (depth > 0) {
      const head = el('div', 'nb-db-filter-group-head');
      const op = selectEl(this.#ctx.t('Filter group mode'), [
        { value: 'and', label: this.#ctx.t('All'), selected: group.op === 'and' },
        { value: 'or', label: this.#ctx.t('Any'), selected: group.op === 'or' },
      ]);
      op.addEventListener('change', () => {
        group.op = op.value === 'or' ? 'or' : 'and';
      });
      const remove = iconBtn('nb-db-filter-remove', icon.x, this.#ctx.t('Remove group'));
      remove.addEventListener('click', () => {
        if (!parentGroup) return;
        parentGroup.conditions = parentGroup.conditions.filter(item => item !== group);
        render();
      });
      head.append(op, remove);
      box.append(head);
    }
    for (const item of group.conditions) {
      if (item.type === 'group') {
        this.#renderFilterGroup(item, box, depth + 1, group, render);
      } else {
        box.append(this.#renderFilterCondition(item, group, render));
      }
    }
    if (depth > 0) {
      const footer = el('div', 'nb-db-filter-group-actions');
      const addCondition = btn('nb-db-filter-add', { text: this.#ctx.t('+ Add condition') });
      addCondition.addEventListener('click', () => {
        const first = columns[0];
        if (!first) return;
        group.conditions.push(defaultFilterForColumn(first));
        render();
      });
      footer.append(addCondition);
      if (depth < 4) {
        const addGroup = btn('nb-db-filter-add', { text: this.#ctx.t('+ Add group') });
        addGroup.addEventListener('click', () => {
          group.conditions.push({ type: 'group', op: 'and', conditions: [] });
          render();
        });
        footer.append(addGroup);
      }
      box.append(footer);
    }
    parent.append(box);
  }

  openGroupPopover(anchor: HTMLElement): void {
    const data = this.#ctx.getData();
    const signal = this.#ctx.getEventsSignal();
    const view = this.#ctx.activeView();
    const content = el('div', 'nb-db-group-popover');
    content.append(popTitle(this.#ctx.t('Group')));
    const groupable =
      view.type === 'board'
        ? ['select', 'multi-select', 'checkbox', 'formula', 'relation']
        : [
            'text',
            'number',
            'date',
            'select',
            'multi-select',
            'checkbox',
            'formula',
            'relation',
          ];
    const select = selectEl(this.#ctx.t('Group by column'), [
      { value: '', label: this.#ctx.t('None'), selected: !view.groupBy },
      ...data.columns
        .filter(column => groupable.includes(column.type))
        .map(column => ({
          value: column.id,
          label: column.name,
          selected: view.groupBy === column.id,
        })),
    ]);
    select.addEventListener('change', () => {
      const groupBy = select.value || null;
      if (!groupBy) {
        this.#ctx.updateActiveView({ groupBy: null });
        this.closePopover();
        return;
      }
      const groups = groupedDatabaseRows(data, { ...view, groupBy });
      this.#ctx.updateActiveView({
        groupBy,
        groupProperties: groups.map(group => {
          const existing = view.groupProperties?.find(item => item.key === group.key);
          return existing ? { ...existing } : { key: group.key };
        }),
      });
      this.closePopover();
    });
    content.append(select);

    const hideEmpty = el('label', 'nb-db-check-row');
    const hideEmptyInput = el('input');
    hideEmptyInput.type = 'checkbox';
    hideEmptyInput.checked = Boolean(view.hideEmptyGroups);
    hideEmptyInput.addEventListener('change', () => {
      this.#ctx.updateActiveView({ hideEmptyGroups: hideEmptyInput.checked });
    }, { signal });
    hideEmpty.append(hideEmptyInput, el('span', undefined, this.#ctx.t('Hide empty groups')));
    content.append(hideEmpty);

    if (view.groupBy) {
      const groups = this.#ctx.groupsFor(view);
      const list = el('div', 'nb-db-group-setting-list');
      groups.forEach((group, index) => {
        list.append(
          this.#orderRow(
            'nb-db-group-setting',
            'nb-db-group-setting-name',
            group.label || this.#ctx.t('No value'),
            group.rows.length,
            group.label || this.#ctx.t('group'),
            this.#ctx.t('group'),
            Boolean(group.hidden),
            index === 0,
            index === groups.length - 1,
            direction => this.#ctx.moveGroup(group.key, direction),
            () => {
              this.closePopover();
              this.#ctx.setGroupProperty(group.key, { hide: !group.hidden });
            },
            signal
          )
        );
      });
      content.append(list);
    }
    this.showPopover(anchor, content);
    select.focus();
  }

  openAddPropertyMenu(anchor: HTMLElement): void {
    this.#openMenuPopover(
      anchor,
      'Add property',
      COLUMN_TYPES.map(type => ({
        label: type.label,
        action: () => this.#ctx.addColumnOfType(type.type, false),
      }))
    );
  }

  openMultiSelectPopover(
    columnId: string,
    rowId: string,
    anchor: HTMLElement
  ): void {
    const ctx = this.#cellContext(columnId, rowId);
    if (!ctx) return;
    const { column, row } = ctx;
    const draft = [...(row.cells[columnId]?.values ?? [])];
    const content = el('div');
    content.append(popTitle(column.name));
    const options = [...new Set([...(column.options ?? []), ...draft])];
    if (options.length === 0) {
      content.append(
        el('div', 'nb-db-filter-empty', this.#ctx.t('Add options in the column settings first.'))
      );
    }
    for (const option of options) {
      const label = el('label', 'nb-db-check-row');
      const input = el('input');
      input.type = 'checkbox';
      input.checked = draft.includes(option);
      input.addEventListener('change', () => {
        if (input.checked) {
          if (!draft.includes(option)) draft.push(option);
        } else {
          const index = draft.indexOf(option);
          if (index >= 0) draft.splice(index, 1);
        }
      });
      label.append(input, el('span', undefined, option));
      content.append(label);
    }
    const actions = el('div', 'nb-db-pop-actions');
    const done = btn(undefined, { text: this.#ctx.t('Done') });
    done.addEventListener('click', () => {
      this.#ctx.commitCell(
        rowId,
        columnId,
        { ...(row.cells[columnId] ?? {}), values: draft },
        `db:${rowId}:${columnId}`
      );
      this.closePopover();
    });
    actions.append(done);
    content.append(actions);
    this.showPopover(anchor, content);
    content.querySelector<HTMLInputElement>('input')?.focus();
  }

  openFilesPopover(
    columnId: string,
    rowId: string,
    anchor: HTMLElement
  ): void {
    const ctx = this.#cellContext(columnId, rowId);
    if (!ctx) return;
    const { column, row } = ctx;
    const files: DatabaseFile[] = (row.cells[columnId]?.files ?? []).map(file => ({
      ...file,
    }));
    const content = el('div');
    content.append(popTitle(column.name));
    const nameInput = el('input');
    nameInput.placeholder = this.#ctx.t('File name');
    nameInput.setAttribute('aria-label', this.#ctx.t('File name'));
    const urlInput = el('input');
    urlInput.type = 'url';
    urlInput.placeholder = 'https://…';
    urlInput.setAttribute('aria-label', this.#ctx.t('File URL'));
    const error = el('div', 'nb-db-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const list = el('div', 'nb-db-file-list');
    const render = (): void => {
      list.replaceChildren();
      files.forEach((file, index) => {
        const fileRow = el('div', 'nb-db-filter-row');
        const link = el('a', undefined, file.name);
        link.href = file.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        const remove = iconBtn('nb-db-filter-remove', icon.x, this.#ctx.t('Remove {name}', file.name));
        remove.addEventListener('click', () => {
          files.splice(index, 1);
          render();
        });
        fileRow.append(link, remove);
        list.append(fileRow);
      });
    };
    const add = btn(undefined, { text: this.#ctx.t('Add file') });
    add.addEventListener('click', () => {
      const name = nameInput.value.trim();
      const url = this.#ctx.sanitizeMediaUrl(urlInput.value, 'file', true);
      if (!name || !url) {
        error.textContent = this.#ctx.t('Name and a valid URL are required.');
        error.hidden = false;
        return;
      }
      files.push({ id: createId('f'), name, url });
      nameInput.value = '';
      urlInput.value = '';
      error.hidden = true;
      render();
    });
    const done = btn(undefined, { text: this.#ctx.t('Done') });
    done.addEventListener('click', () => {
      this.#ctx.commitCell(
        rowId,
        columnId,
        { ...(row.cells[columnId] ?? {}), files },
        `db:${rowId}:${columnId}`
      );
      this.closePopover();
    });
    const actions = el('div', 'nb-db-pop-actions');
    actions.append(add, done);
    content.append(nameInput, urlInput, error, list, actions);
    render();
    this.showPopover(anchor, content);
    nameInput.focus();
  }

  openImagePopover(
    columnId: string,
    rowId: string,
    anchor: HTMLElement
  ): void {
    const ctx = this.#cellContext(columnId, rowId);
    if (!ctx) return;
    const { column, row } = ctx;
    const current = this.#ctx.sanitizeMediaUrl(row.cells[columnId]?.text, 'image', false);
    const content = el('div');
    content.append(popTitle(column.name));
    if (current) {
      const preview = el('div', 'nb-db-img-preview');
      const img = el('img');
      img.src = current;
      img.alt = '';
      img.loading = 'lazy';
      preview.append(img);
      content.append(preview);
    }
    const urlInput = el('input');
    urlInput.type = 'url';
    urlInput.placeholder = 'https://…';
    urlInput.setAttribute('aria-label', this.#ctx.t('Image URL'));
    urlInput.value = current ?? '';
    const error = el('div', 'nb-db-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;

    const mergeKey = `db:${rowId}:${columnId}`;
    const saveUrl = (): void => {
      const trimmed = urlInput.value.trim();
      if (!trimmed) {
        this.#ctx.commitCell(rowId, columnId, {}, mergeKey);
        this.closePopover();
        return;
      }
      const safe = this.#ctx.sanitizeMediaUrl(trimmed, 'image', true);
      if (!safe) {
        error.textContent = this.#ctx.t('Enter a valid image URL.');
        error.hidden = false;
        return;
      }
      this.#ctx.commitCell(rowId, columnId, { text: safe }, mergeKey);
      this.closePopover();
    };

    urlInput.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      saveUrl();
    });

    const actions = el('div', 'nb-db-pop-actions');
    const upload = this.#ctx.getUploadImage();
    if (upload) {
      const fileInput = el('input');
      fileInput.type = 'file';
      fileInput.accept = 'image/*';
      fileInput.hidden = true;
      const uploadBtn = btn(undefined, { text: this.#ctx.t('Upload image') });
      uploadBtn.addEventListener('click', () => fileInput.click());
      fileInput.addEventListener('change', async () => {
        const file = fileInput.files?.[0];
        const activeUpload = this.#ctx.getUploadImage();
        if (!file || !activeUpload) return;
        uploadBtn.disabled = true;
        uploadBtn.textContent = this.#ctx.t('Uploading…');
        error.hidden = true;
        const stale = (): boolean =>
          !content.isConnected ||
          !this.#ctx.rootElement.isConnected ||
          this.#ctx.getReadonly();
        try {
          const res = await activeUpload(file);
          if (stale()) return;
          const latest = this.#ctx.getData();
          if (
            !latest.rows.some(item => item.id === rowId) ||
            !latest.columns.some(item => item.id === columnId && item.type === 'image')
          ) {
            return;
          }
          const rawSrc = typeof res === 'string' ? res : res?.src;
          const safe = this.#ctx.sanitizeMediaUrl(rawSrc, 'image', true);
          if (safe) {
            this.#ctx.commitCell(rowId, columnId, { text: safe }, mergeKey);
            this.closePopover();
            return;
          }
          error.textContent = this.#ctx.t('Could not upload image.');
          error.hidden = false;
        } catch {
          if (stale()) return;
          error.textContent = this.#ctx.t('Could not upload image.');
          error.hidden = false;
        } finally {
          uploadBtn.disabled = false;
          uploadBtn.textContent = this.#ctx.t('Upload image');
          fileInput.value = '';
        }
      });
      actions.append(fileInput, uploadBtn);
    }

    const save = btn(undefined, { text: this.#ctx.t('Save') });
    save.addEventListener('click', saveUrl);
    actions.append(save);
    if (current) {
      const remove = btn('danger', { text: this.#ctx.t('Remove') });
      remove.addEventListener('click', () => {
        this.#ctx.commitCell(rowId, columnId, {}, mergeKey);
        this.closePopover();
      });
      actions.append(remove);
    }

    content.append(urlInput, error, actions);
    this.showPopover(anchor, content);
    urlInput.focus();
    urlInput.select();
  }

  openPeoplePopover(
    columnId: string,
    rowId: string,
    anchor: HTMLElement
  ): void {
    const ctx = this.#cellContext(columnId, rowId);
    if (!ctx) return;
    const { column, row } = ctx;
    const existing = row.cells[columnId]?.people ?? [];
    const content = el('div');
    content.append(popTitle(column.name));
    const input = el('input');
    input.value = existing.map(person => person.label).join(', ');
    input.placeholder = this.#ctx.t('Ada, Lin');
    input.setAttribute('aria-label', this.#ctx.t('People'));
    const hint = el('div', 'nb-db-filter-empty', this.#ctx.t('Separate names with commas.'));
    const done = btn(undefined, { text: this.#ctx.t('Done') });
    const actions = el('div', 'nb-db-pop-actions');
    actions.append(done);
    done.addEventListener('click', () => {
      const labels = input.value
        .split(',')
        .map(value => value.trim())
        .filter(Boolean);
      const unchanged =
        labels.length === existing.length &&
        labels.every((label, index) => label === existing[index]?.label);
      const used = new Set<string>();
      const people = unchanged
        ? existing
        : labels.map(label => {
            const match = existing.find(
              person => person.label === label && !used.has(person.id)
            );
            if (match) {
              used.add(match.id);
              return match;
            }
            return { id: createId('p'), label };
          });
      this.#ctx.commitCell(
        rowId,
        columnId,
        { ...(row.cells[columnId] ?? {}), people },
        `db:${rowId}:${columnId}`
      );
      this.closePopover();
    });
    content.append(input, hint, actions);
    this.showPopover(anchor, content);
    input.focus();
    input.select();
  }

  #buildNumberFormatField(column: DatabaseColumn): {
    field: HTMLElement;
    formatSelect: HTMLSelectElement;
    decimals: HTMLInputElement;
    decimalPatch: () => { decimal?: number };
  } {
    const field = el('div', 'nb-db-field nb-db-number-format');
    const formatSelect = selectEl(this.#ctx.t('Number format'), [
      { value: 'number', label: this.#ctx.t('Number'), selected: (column.data?.format ?? 'number') === 'number' },
      { value: 'currency', label: this.#ctx.t('Currency'), selected: (column.data?.format ?? 'number') === 'currency' },
      { value: 'percent', label: this.#ctx.t('Percent'), selected: (column.data?.format ?? 'number') === 'percent' },
      { value: 'decimal', label: this.#ctx.t('Decimal'), selected: (column.data?.format ?? 'number') === 'decimal' },
    ]);
    const decimals = el('input');
    decimals.type = 'number';
    decimals.min = '0';
    decimals.max = '6';
    decimals.step = '1';
    const defaultDecimals =
      typeof column.data?.decimal === 'number'
        ? column.data.decimal
        : column.data?.format === 'currency'
          ? 2
          : 0;
    decimals.value = String(defaultDecimals);
    let decimalTouched = false;
    decimals.addEventListener('input', () => {
      decimalTouched = true;
    });
    decimals.setAttribute('aria-label', this.#ctx.t('Decimal places'));
    const decimalPatch = (): { decimal?: number } =>
      decimalTouched || typeof column.data?.decimal === 'number'
        ? {
            decimal: Math.max(
              0,
              Math.min(6, Math.round(Number(decimals.value) || 0))
            ),
          }
        : {};
    field.append(el('span', undefined, this.#ctx.t('Format')), formatSelect, decimals);
    field.style.display = column.type === 'number' ? '' : 'none';
    return { field, formatSelect, decimals, decimalPatch };
  }

  async openComputed(
    columnId: string,
    anchor: HTMLElement | FloatingAnchor,
    rowId?: string
  ) {
    const ctx = this.#ctx;
    const { host } = ctx;
    const { resolveDatabase } = host;
    const data = ctx.getData();
    const column = data.columns.find(c => c.id === columnId);
    if (!column || ctx.getReadonly()) return;
    const content = el('div', 'nb-db-column-popover');
    const save = (patch: Partial<DatabaseColumn>, reset = false) => {
      const latest = ctx.getData();
      const rows = reset
        ? clearDatabaseColumnCells(latest.rows, columnId)
        : latest.rows;
      ctx.commit({
        ...latest,
        rows,
        columns: latest.columns.map(c =>
          c.id === columnId ? { ...c, ...patch } : c
        ),
      });
      this.closePopover();
    };
    const action = (label: string, fn: () => void) => {
      const button = btn(undefined, { text: label });
      button.onclick = fn;
      content.append(button);
    };
    if (column.type === 'formula') {
      const input = el('textarea');
      input.setAttribute('aria-label', this.#ctx.t('Formula expression'));
      input.value = formulaNames(
        column.formula?.expression ?? '',
        data,
        resolveDatabase,
        true
      );
      content.append(popTitle(this.#ctx.t('Edit formula')), input);
      action(this.#ctx.t('Save formula'), () =>
        save({
          formula: {
            ...column.formula,
            expression: formulaNames(
              input.value,
              ctx.getData(),
              resolveDatabase
            ),
          },
        })
      );
      this.showPopover(anchor, content);
      input.focus();
      return;
    }
    const rel = column.relation;
    const search = el('input');
    search.type = 'search';
    const list = el('div', 'nb-db-pop-actions');
    if (rowId && rel) {
      const evaluation = new DatabaseEvalContext(resolveDatabase);
      search.setAttribute('aria-label', this.#ctx.t('Search rows'));
      content.append(popTitle(this.#ctx.t('Linked rows')), search, list);
      const render = () => {
        const target = resolveDatabase(rel.databaseId, rel.pageId);
        const title = target && databaseTitleColumn(target);
        const refs =
          ctx.getData().rows.find(r => r.id === rowId)?.cells[columnId]
            ?.relations ?? [];
        const options = new Map(refs.map(r => [r.rowId, r.label ?? r.rowId]));
        const rows = target && title && isComputedColumn(title)
          ? evaluation.project(target).rows
          : target?.rows;
        for (const row of rows ?? []) {
          const label = title && databaseCellText(row.cells[title.id], title.type);
          options.set(row.id, label || options.get(row.id) || row.id);
        }
        const query = search.value.toLowerCase();
        list.replaceChildren();
        for (const [id, label] of options) {
          if (!label.toLowerCase().includes(query))
            continue;
          const selected = refs.some(ref => ref.rowId === id);
          const button = btn(undefined, { text: label });
          button.setAttribute('aria-pressed', String(selected));
          button.onclick = () => {
            const relations = selected
              ? refs.filter(r => r.rowId !== id)
              : [...(rel.limit ? [] : refs), { rowId: id, label }];
            ctx.commitCell(
              rowId,
              columnId,
              relations.length ? { relations } : {}
            );
            render();
          };
          list.append(button);
        }
      };
      search.oninput = render;
      render();
      this.showPopover(anchor, content);
      search.focus();
      return;
    }
    const target = el('select');
    const reverse = el('select');
    const single = el('input');
    single.type = 'checkbox';
    single.checked = rel?.limit === 1;
    const field = (label: string, control: HTMLElement) => {
      const wrapper = el('label', 'nb-db-field');
      wrapper.append(label, control);
      content.append(wrapper);
    };
    field(this.#ctx.t('Search databases'), search);
    field(this.#ctx.t('Target database'), target);
    field(this.#ctx.t('Reverse property'), reverse);
    field(this.#ctx.t('Single row'), single);
    let targets: readonly DatabaseTarget[] = [];
    const refreshReverse = (selected = rel?.syncedColumnId) => {
      const choice = targets[target.selectedIndex];
      const db =
        choice && resolveDatabase(choice.databaseId, choice.pageId);
      reverse.replaceChildren(new Option(this.#ctx.t('One-way'), ''));
      for (const c of db?.columns ?? [])
        if (c.type === 'relation' && compatibleReverse(c.relation, host.databaseId, columnId, choice?.pageId && host.pageId)) {
          reverse.add(
            new Option(c.name, c.id, false, c.id === selected)
          );
        }
    };
    target.onchange = () => refreshReverse();
    let generation = 0;
    const refresh = async () => {
      const token = ++generation;
      const results = await host.databaseTargets(search.value);
      if (token !== generation) return;
      targets = results;
      target.replaceChildren(
        ...targets.map(
          t =>
            new Option(
              t.title,
              t.databaseId,
              false,
              t.databaseId === rel?.databaseId && t.pageId === rel.pageId
            )
        )
      );
      refreshReverse();
    };
    search.oninput = refresh;
    action(this.#ctx.t('Save relation'), () => {
      const choice = targets[target.selectedIndex];
      if (!choice) return;
      const { databaseId, pageId } = choice;
      const paired = reverse.value;
      refreshReverse(paired);
      if (paired !== reverse.value) return;
      save(
        {
          relation: {
            databaseId,
            ...(pageId ? { pageId } : {}),
            ...(single.checked ? { limit: 1 } : {}),
            ...(reverse.value ? { syncedColumnId: reverse.value } : {}),
          },
        },
        databaseId !== rel?.databaseId || pageId !== rel?.pageId
      );
    });
    this.showPopover(anchor, content);
    await refresh();
  }

  openColumnPopover(columnId: string, anchor: HTMLElement | FloatingAnchor): void {
    const { t } = this.#ctx;
    if (this.#ctx.getReadonly()) return;
    const data = this.#ctx.getData();
    const column = data.columns.find(item => item.id === columnId);
    if (!column) return;
    const view = this.#ctx.activeView();
    const state = this.#ctx.columnStates(view).find(item => item.column.id === columnId);
    const isTitle = this.#ctx.titleColumn(view)?.id === columnId;
    const content = el('div', 'nb-db-column-popover');
    content.append(popTitle(t('Column')));

    const nameField = el('label', 'nb-db-field');
    const nameInput = el('input');
    nameInput.value = column.name;
    nameInput.disabled = isTitle;
    nameField.append(el('span', undefined, t('Name')), nameInput);

    const typeField = el('label', 'nb-db-field');
    const typeSelect = el('select');
    typeSelect.disabled = isTitle;
    for (const type of COLUMN_TYPES) {
      const option = el('option');
      option.value = type.type;
      option.textContent = t(type.label);
      option.selected = type.type === column.type;
      typeSelect.append(option);
    }
    typeField.append(el('span', undefined, t('Type')), typeSelect);

    const optionsField = el('label', 'nb-db-field');
    const optionsInput = el('input');
    optionsInput.value = column.options?.join(', ') ?? 'Todo, In progress, Done';
    optionsField.append(el('span', undefined, t('Options (comma separated)')), optionsInput);
    const { field: numberField, formatSelect, decimals, decimalPatch } =
      this.#buildNumberFormatField(column);
    const syncOptionsVisibility = (): void => {
      optionsField.style.display =
        typeSelect.value === 'select' || typeSelect.value === 'multi-select'
          ? ''
          : 'none';
      numberField.style.display = typeSelect.value === 'number' ? '' : 'none';
    };
    typeSelect.addEventListener('change', syncOptionsVisibility);
    syncOptionsVisibility();

    const actions = el('div', 'nb-db-pop-actions');
    const apply = (): void => {
      this.#ctx.commitColumnFields(
        columnId,
        nameInput.value,
        typeSelect.value as DatabaseColumnType,
        optionsInput.value,
        columns => {
          if (typeSelect.value !== 'number') return columns;
          return columns.map(item =>
            item.id === columnId
              ? {
                  ...item,
                  data: {
                    ...(item.data ?? {}),
                    format: formatSelect.value,
                    ...decimalPatch(),
                  },
                }
              : item
          );
        }
      );
    };
    const action = (
      label: string,
      iconMarkup: string,
      handler: () => void,
      options: { applyFirst?: boolean; danger?: boolean } = {}
    ): void => {
      const button = btn(options.danger ? 'danger' : undefined, {
        html: iconMarkup, label,
      });
      button.addEventListener('click', () => {
        if (options.applyFirst) apply();
        this.closePopover();
        handler();
      });
      actions.append(button);
    };
    if (isComputedColumn(column)) {
      action(
        column.type === 'formula' ? t('Edit formula') : t('Configure relation'),
        icon.check,
        () => {
          void this.openComputed(columnId, anchor);
        }
      );
    }
    action(t('Done'), icon.check, () => {}, { applyFirst: true });
    const hidden = state?.hide ?? false;
    action(hidden ? t('Show In View') : t('Hide In View'), icon.checkboxSquare, () => {
      this.#ctx.patchViewColumn(columnId, { hide: !hidden });
    });
    action(
      t('Filter'),
      icon.filter,
      () => {
        this.#ctx.addFilterForColumn(columnId);
        queueMicrotask(() => {
          const current =
            this.#ctx.rootElement.querySelector<HTMLElement>(
              `th[data-column-id="${CSS.escape(columnId)}"] .nb-db-col-head`
            ) ?? anchor;
          this.openFilterPopover(current);
        });
      },
      { applyFirst: true }
    );
    action(
      t('Sort Ascending'),
      icon.sortAsc,
      () => this.#ctx.updateActiveView({ sorts: [{ columnId, direction: 'asc' }], sort: null }),
      { applyFirst: true }
    );
    action(
      t('Sort Descending'),
      icon.sortDesc,
      () => this.#ctx.updateActiveView({ sorts: [{ columnId, direction: 'desc' }], sort: null }),
      { applyFirst: true }
    );
    action(
      t('Insert Left Column'),
      icon.arrowLeft,
      () => this.#ctx.insertColumn(columnId, false),
      { applyFirst: true }
    );
    action(
      t('Insert Right Column'),
      icon.arrowRight,
      () => this.#ctx.insertColumn(columnId, true),
      { applyFirst: true }
    );
    if (!isTitle) {
      action(t('Move Left'), icon.arrowLeft, () => this.#ctx.moveColumn(columnId, -1));
      action(t('Move Right'), icon.arrowRight, () => this.#ctx.moveColumn(columnId, 1));
    }
    action(t('Duplicate'), icon.duplicate, () => this.#ctx.duplicateColumn(columnId));
    if (data.columns.length > 1) {
      action(t('Delete'), icon.trashSmall, () => this.#ctx.deleteColumn(columnId), {
        danger: true,
      });
    }

    if (column.type === 'number') {
      const commitFormat = (): void => {
        const currentData = this.#ctx.getData();
        const colData = {
          ...(column.data ?? {}),
          format: formatSelect.value,
          ...decimalPatch(),
        };
        this.#ctx.commit({
          ...currentData,
          columns: currentData.columns.map(item =>
            item.id === columnId ? { ...item, data: colData } : item
          ),
        });
      };
      formatSelect.addEventListener('change', commitFormat);
      decimals.addEventListener('change', commitFormat);
    }

    nameInput.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        apply();
        this.closePopover();
      }
    });

    content.append(nameField, typeField, optionsField, numberField, actions);
    this.showPopover(anchor, content);
    if (!isTitle) {
      nameInput.focus();
      nameInput.select();
    }
  }

  openRowPopover(rowId: string, anchor: HTMLElement | FloatingAnchor): void {
    if (this.#ctx.getReadonly()) return;
    const actions = this.#openMenuPopover(anchor, 'Row', [
      { label: 'Open record', action: () => this.#ctx.openDetailPanel(rowId) },
      { label: 'Insert above', action: () => this.#ctx.insertRow(rowId, false) },
      { label: 'Insert below', action: () => this.#ctx.insertRow(rowId, true) },
      { label: 'Duplicate', action: () => this.#ctx.duplicateRow(rowId) },
      { label: 'Delete', action: () => this.#ctx.deleteRow(rowId), danger: true },
    ]);
    actions.querySelector<HTMLButtonElement>('button')?.focus();
  }

  openSelectPopover(columnId: string, rowId: string, anchor: HTMLElement): void {
    if (this.#ctx.getReadonly()) return;
    const data = this.#ctx.getData();
    const column = data.columns.find(item => item.id === columnId);
    if (!column) return;
    const content = el('div');
    content.append(popTitle(column.name));
    const current = data.rows.find(row => row.id === rowId)?.cells[columnId]?.text ?? '';
    const options = column.options ?? [];
    for (const option of options) {
      const button = btn('nb-db-opt');
      button.append(el('span', 'nb-db-dot'), el('span', undefined, option));
      if (option === current) button.style.fontWeight = '600';
      button.addEventListener('click', () => {
        this.#ctx.commitCell(rowId, columnId, { text: option }, `db:${rowId}:${columnId}`);
        this.closePopover();
      });
      content.append(button);
    }
    if (options.length === 0) {
      const empty = el('div', 'nb-db-empty', this.#ctx.t('No options yet.'));
      empty.style.height = 'auto';
      content.append(empty);
    }
    if (current) {
      const clear = btn('nb-db-opt');
      clear.append(el('span', 'nb-db-opt-clear', this.#ctx.t('Clear')));
      clear.addEventListener('click', () => {
        this.#ctx.commitCell(rowId, columnId, {}, `db:${rowId}:${columnId}`);
        this.closePopover();
      });
      content.append(clear);
    }
    const edit = btn('nb-db-opt');
    edit.append(el('span', 'nb-db-opt-clear', this.#ctx.t('Edit options…')));
    edit.addEventListener('click', () => {
      this.closePopover();
      this.openColumnPopover(columnId, anchor);
    });
    content.append(edit);
    this.showPopover(anchor, content);
    content.querySelector<HTMLButtonElement>('.nb-db-opt')?.focus();
  }
}
