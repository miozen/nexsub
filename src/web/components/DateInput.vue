<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

const props = withDefaults(
  defineProps<{
    modelValue?: string;
    required?: boolean;
    disabled?: boolean;
    placeholder?: string;
    clearable?: boolean;
    title?: string;
  }>(),
  {
    modelValue: "",
    required: false,
    disabled: false,
    placeholder: "YYYY-MM-DD",
    clearable: undefined,
    title: undefined,
  },
);

const emit = defineEmits<{
  "update:modelValue": [value: string];
  change: [value: string];
}>();

const wrapRef = ref<HTMLElement | null>(null);
const popoverRef = ref<HTMLElement | null>(null);
const isOpen = ref(false);
const textValue = ref(props.modelValue || "");

const todayDate = new Date();
const todayIso = formatIsoDate(
  todayDate.getFullYear(),
  todayDate.getMonth() + 1,
  todayDate.getDate(),
);

const viewYear = ref(todayDate.getFullYear());
const viewMonth = ref(todayDate.getMonth() + 1); // 1..12

const popoverStyle = ref<Record<string, string>>({});

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatIsoDate(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function parseIsoDate(raw: string): { year: number; month: number; day: number } | null {
  const s = raw.trim();
  if (!s) return null;
  let y: number;
  let m: number;
  let d: number;

  const sepMatch = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  const compactMatch = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (sepMatch) {
    y = Number(sepMatch[1]);
    m = Number(sepMatch[2]);
    d = Number(sepMatch[3]);
  } else if (compactMatch) {
    y = Number(compactMatch[1]);
    m = Number(compactMatch[2]);
    d = Number(compactMatch[3]);
  } else {
    return null;
  }

  if (y < 1970 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
    return null;
  }
  return { year: y, month: m, day: d };
}

watch(
  () => props.modelValue,
  (val) => {
    textValue.value = val || "";
    const parsed = parseIsoDate(val || "");
    if (parsed) {
      viewYear.value = parsed.year;
      viewMonth.value = parsed.month;
    }
  },
  { immediate: true },
);

const canClear = computed(() =>
  props.clearable !== undefined ? props.clearable : !props.required,
);

const yearOptions = computed(() => {
  const baseYear = todayDate.getFullYear();
  const minY = Math.min(baseYear - 10, viewYear.value - 2);
  const maxY = Math.max(baseYear + 10, viewYear.value + 2);
  const list: number[] = [];
  for (let y = minY; y <= maxY; y += 1) {
    list.push(y);
  }
  return list;
});

interface CalendarCell {
  iso: string;
  day: number;
  inMonth: boolean;
  isToday: boolean;
  isSelected: boolean;
}

const calendarCells = computed<CalendarCell[]>(() => {
  const y = viewYear.value;
  const m = viewMonth.value;
  const firstDay = new Date(y, m - 1, 1);
  // Monday-first grid: Mon=0..Sun=6
  const startOffset = (firstDay.getDay() + 6) % 7;
  const daysInMonth = new Date(y, m, 0).getDate();
  const prevMonthDays = new Date(y, m - 1, 0).getDate();

  const selectedIso = props.modelValue || "";
  const cells: CalendarCell[] = [];

  for (let i = startOffset - 1; i >= 0; i -= 1) {
    const prevDate = new Date(y, m - 2, prevMonthDays - i);
    const iso = formatIsoDate(
      prevDate.getFullYear(),
      prevDate.getMonth() + 1,
      prevDate.getDate(),
    );
    cells.push({
      iso,
      day: prevDate.getDate(),
      inMonth: false,
      isToday: iso === todayIso,
      isSelected: iso === selectedIso,
    });
  }

  for (let d = 1; d <= daysInMonth; d += 1) {
    const iso = formatIsoDate(y, m, d);
    cells.push({
      iso,
      day: d,
      inMonth: true,
      isToday: iso === todayIso,
      isSelected: iso === selectedIso,
    });
  }

  const remaining = (7 - (cells.length % 7)) % 7;
  for (let d = 1; d <= remaining; d += 1) {
    const nextDate = new Date(y, m, d);
    const iso = formatIsoDate(
      nextDate.getFullYear(),
      nextDate.getMonth() + 1,
      nextDate.getDate(),
    );
    cells.push({
      iso,
      day: nextDate.getDate(),
      inMonth: false,
      isToday: iso === todayIso,
      isSelected: iso === selectedIso,
    });
  }

  return cells;
});

function emitValue(nextVal: string): void {
  textValue.value = nextVal;
  if (nextVal !== props.modelValue) {
    emit("update:modelValue", nextVal);
    emit("change", nextVal);
  }
}

function updatePosition(): void {
  if (!wrapRef.value) return;
  const rect = wrapRef.value.getBoundingClientRect();
  const popWidth = 276;
  const popHeight = 310;
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  let left = rect.left;
  if (left + popWidth > vw - 12) {
    left = Math.max(12, vw - popWidth - 12);
  }
  let top = rect.bottom + 4;
  if (top + popHeight > vh - 12 && rect.top - popHeight - 4 >= 12) {
    top = rect.top - popHeight - 4;
  }

  popoverStyle.value = {
    position: "fixed",
    top: `${Math.round(top)}px`,
    left: `${Math.round(left)}px`,
    width: `${popWidth}px`,
    zIndex: "2200",
  };
}

function openPopover(): void {
  if (props.disabled) return;
  const parsed = parseIsoDate(textValue.value || props.modelValue || "");
  if (parsed) {
    viewYear.value = parsed.year;
    viewMonth.value = parsed.month;
  } else {
    viewYear.value = todayDate.getFullYear();
    viewMonth.value = todayDate.getMonth() + 1;
  }
  isOpen.value = true;
  void nextTick(updatePosition);
}

function closePopover(): void {
  isOpen.value = false;
}

function togglePopover(): void {
  if (isOpen.value) {
    closePopover();
  } else {
    openPopover();
  }
}

function prevMonth(): void {
  if (viewMonth.value === 1) {
    viewYear.value -= 1;
    viewMonth.value = 12;
  } else {
    viewMonth.value -= 1;
  }
}

function nextMonth(): void {
  if (viewMonth.value === 12) {
    viewYear.value += 1;
    viewMonth.value = 1;
  } else {
    viewMonth.value += 1;
  }
}

function selectIso(iso: string): void {
  emitValue(iso);
  closePopover();
}

function selectToday(): void {
  selectIso(todayIso);
}

function clearDate(): void {
  emitValue("");
  closePopover();
}

function commitTextInput(): void {
  const trimmed = textValue.value.trim();
  if (!trimmed) {
    if (!props.required) {
      emitValue("");
    } else {
      textValue.value = props.modelValue || "";
    }
    return;
  }
  const parsed = parseIsoDate(trimmed);
  if (parsed) {
    const normalized = formatIsoDate(parsed.year, parsed.month, parsed.day);
    viewYear.value = parsed.year;
    viewMonth.value = parsed.month;
    emitValue(normalized);
  } else {
    textValue.value = props.modelValue || "";
  }
}

function handleKeydown(ev: KeyboardEvent): void {
  if (ev.key === "Enter") {
    commitTextInput();
    closePopover();
  } else if (ev.key === "Escape") {
    closePopover();
  }
}

function handleDocumentPointerDown(ev: MouseEvent): void {
  if (!isOpen.value) return;
  const target = ev.target as Node | null;
  if (!target) return;
  if (wrapRef.value?.contains(target) || popoverRef.value?.contains(target)) {
    return;
  }
  closePopover();
}

function handleWindowResizeOrScroll(ev: Event): void {
  if (!isOpen.value) return;
  if (ev.type === "scroll" && popoverRef.value?.contains(ev.target as Node)) {
    return;
  }
  updatePosition();
}

onMounted(() => {
  document.addEventListener("mousedown", handleDocumentPointerDown);
  window.addEventListener("resize", handleWindowResizeOrScroll);
  window.addEventListener("scroll", handleWindowResizeOrScroll, true);
});

onBeforeUnmount(() => {
  document.removeEventListener("mousedown", handleDocumentPointerDown);
  window.removeEventListener("resize", handleWindowResizeOrScroll);
  window.removeEventListener("scroll", handleWindowResizeOrScroll, true);
});
</script>

<template>
  <div ref="wrapRef" class="date-input-wrap" :title="props.title">
    <input
      v-model="textValue"
      type="text"
      inputmode="numeric"
      autocomplete="off"
      class="date-input-field"
      :placeholder="props.placeholder"
      :required="props.required"
      :disabled="props.disabled"
      @focus="openPopover"
      @blur="commitTextInput"
      @keydown="handleKeydown"
    />
    <button
      type="button"
      class="date-input-trigger"
      aria-label="选择日期"
      :disabled="props.disabled"
      @mousedown.prevent
      @click="togglePopover"
    >
      <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6">
        <rect x="3" y="4.5" width="14" height="12.5" rx="2" />
        <path d="M3 8.5h14M6.5 2.5v3M13.5 2.5v3" stroke-linecap="round" />
      </svg>
    </button>

    <Teleport to="body">
      <div
        v-if="isOpen"
        ref="popoverRef"
        class="date-popover"
        :style="popoverStyle"
        @mousedown.prevent
      >
        <div class="date-popover-header">
          <button type="button" class="date-nav-btn" aria-label="上个月" @click="prevMonth">
            ‹
          </button>
          <div class="date-select-group">
            <select
              v-model.number="viewYear"
              class="date-select"
              aria-label="选择年份"
              @mousedown.stop
            >
              <option v-for="y in yearOptions" :key="y" :value="y">{{ y }}年</option>
            </select>
            <select
              v-model.number="viewMonth"
              class="date-select"
              aria-label="选择月份"
              @mousedown.stop
            >
              <option v-for="m in 12" :key="m" :value="m">{{ m }}月</option>
            </select>
          </div>
          <button type="button" class="date-nav-btn" aria-label="下个月" @click="nextMonth">
            ›
          </button>
        </div>

        <div class="date-weekdays">
          <span>一</span>
          <span>二</span>
          <span>三</span>
          <span>四</span>
          <span>五</span>
          <span>六</span>
          <span>日</span>
        </div>

        <div class="date-grid">
          <button
            v-for="cell in calendarCells"
            :key="cell.iso"
            type="button"
            class="date-cell"
            :class="{
              'is-muted': !cell.inMonth,
              'is-today': cell.isToday,
              'is-selected': cell.isSelected,
            }"
            @click="selectIso(cell.iso)"
          >
            {{ cell.day }}
          </button>
        </div>

        <div class="date-popover-footer">
          <button type="button" class="date-foot-btn" @click="selectToday">今天</button>
          <button v-if="canClear" type="button" class="date-foot-btn is-muted" @click="clearDate">
            清除
          </button>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.date-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
  width: 100%;
}

.date-input-field {
  width: 100%;
  padding-right: 2.1rem;
  font-variant-numeric: tabular-nums;
}

.date-input-trigger {
  position: absolute;
  right: 0.35rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.7rem;
  height: 1.7rem;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted, #64748b);
  cursor: pointer;
}

.date-input-trigger:hover:not(:disabled) {
  background: rgba(148, 163, 184, 0.16);
  color: var(--text, #0f172a);
}

.date-input-trigger:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
</style>

<style>
.date-popover {
  background: var(--surface, #ffffff);
  border: 1px solid var(--border, #e2e8f0);
  border-radius: 12px;
  box-shadow: 0 12px 32px rgba(15, 23, 42, 0.16);
  padding: 0.65rem;
  color: var(--text, #0f172a);
  font-size: 0.875rem;
  user-select: none;
}

.date-popover-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.35rem;
  margin-bottom: 0.5rem;
}

.date-select-group {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  flex: 1;
  justify-content: center;
}

.date-select {
  height: 1.85rem;
  padding: 0 0.35rem;
  border: 1px solid var(--border, #cbd5e1);
  border-radius: 6px;
  background: var(--surface, #ffffff);
  color: var(--text, #0f172a);
  font-size: 0.84rem;
  font-weight: 500;
  cursor: pointer;
}

.date-nav-btn {
  width: 1.85rem;
  height: 1.85rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border, #e2e8f0);
  border-radius: 6px;
  background: var(--surface-subtle, #f8fafc);
  color: var(--text, #0f172a);
  font-size: 1rem;
  line-height: 1;
  cursor: pointer;
}

.date-nav-btn:hover {
  background: var(--border, #e2e8f0);
}

.date-weekdays {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  text-align: center;
  font-size: 0.75rem;
  color: var(--text-muted, #64748b);
  margin-bottom: 0.25rem;
}

.date-grid {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  gap: 2px;
}

.date-cell {
  height: 2rem;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text, #0f172a);
  font-size: 0.84rem;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}

.date-cell:hover {
  background: rgba(14, 165, 233, 0.12);
}

.date-cell.is-muted {
  color: var(--text-muted, #94a3b8);
  opacity: 0.55;
}

.date-cell.is-today {
  border: 1px solid var(--primary, #0284c7);
  font-weight: 600;
}

.date-cell.is-selected {
  background: var(--primary, #0284c7);
  color: #ffffff;
  opacity: 1;
  font-weight: 600;
}

.date-popover-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 0.5rem;
  padding-top: 0.45rem;
  border-top: 1px solid var(--border, #e2e8f0);
}

.date-foot-btn {
  border: none;
  background: transparent;
  color: var(--primary, #0284c7);
  font-size: 0.82rem;
  font-weight: 500;
  padding: 0.2rem 0.45rem;
  border-radius: 6px;
  cursor: pointer;
}

.date-foot-btn:hover {
  background: rgba(14, 165, 233, 0.1);
}

.date-foot-btn.is-muted {
  color: var(--text-muted, #64748b);
}
</style>
