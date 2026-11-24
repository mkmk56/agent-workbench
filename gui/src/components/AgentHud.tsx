import {
  Circle,
  Hourglass,
  Mail,
  Play,
  TriangleAlert,
} from '../ui/icons';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import dshMark from '../assets/sidebar/dsh-mark.png';
import claudeMark from '../assets/sidebar/claude-mark.png';
import museMark from '../assets/sidebar/muse-mark.png';
import type { EngineStatus } from '../types';
import { useEngineEventsStatus } from '../lib/engine';
import {
  hudElapsedLabel,
  useHudConfig,
  useHudData,
  type HudAgentId,
  type HudSlot,
  type HudState,
} from '../lib/hud';
import { navigate } from '../lib/router';
import { PaperPlaneLayer } from './PaperPlaneLayer';

const GLYPHS: Record<HudAgentId, string> = {
  muse: museMark,
  claude: claudeMark,
  dsh: dshMark,
};

function AgentGlyph({ id, size }: { id: HudAgentId; size: number }) {
  return (
    <img
      className="hud-glyph"
      src={GLYPHS[id]}
      alt=""
      width={size}
      height={size}
      style={{ width: size, height: size }}
      draggable={false}
    />
  );
}

const STATE_ICONS: Record<HudState, ReactNode> = {
  idle: <Circle size={9} strokeWidth={2.2} aria-hidden="true" />,
  working: (
    <Play size={8} strokeWidth={2.2} fill="currentColor" aria-hidden="true" />
  ),
  waiting: <Hourglass size={9} strokeWidth={2.2} aria-hidden="true" />,
  error: <TriangleAlert size={9} strokeWidth={2.2} aria-hidden="true" />,
};

function slotAria(slot: HudSlot): string {
  const parts = [`${slot.name}`, slot.statusText];
  if (slot.activeCount > 0) {
    parts.push(`${slot.activeCount} 个活跃任务`);
  }
  if (slot.unread > 0) {
    parts.push(`${slot.unread} 条未读`);
  }
  if (slot.queued > 0) {
    parts.push(`${slot.queued} 条消息排队待发`);
  }
  return parts.join('，');
}

function StatusBadge({ state, label }: { state: HudState; label: string }) {
  return (
    <span className={`hud-badge hud-badge--${state}`}>
      {STATE_ICONS[state]}
      <span>{label}</span>
    </span>
  );
}

function HudPopover({
  slot,
  note,
  id,
  top,
  left,
}: {
  slot: HudSlot;
  note?: string;
  id: string;
  top: number;
  left: number;
}) {
  return (
    <div
      className="hud-popover"
      role="tooltip"
      id={id}
      style={{ top, left, maxWidth: `calc(100vw - ${left + 12}px)` }}
    >
      <div className="hud-popover__head">
        <span className="hud-popover__icon" aria-hidden="true">
          <AgentGlyph id={slot.id} size={18} />
        </span>
        <span className="hud-popover__name">{slot.name}</span>
        <StatusBadge state={slot.state} label={slot.statusText} />
      </div>
      <p className="hud-popover__detail">{slot.detail}</p>
      {note != null && (
        <p className="hud-popover__error">
          <TriangleAlert size={12} strokeWidth={2} aria-hidden="true" />
          <span>{note}</span>
        </p>
      )}
      <dl className="hud-popover__meta">
        <dt>模型</dt>
        <dd>{slot.model}</dd>
        <dt>活跃任务</dt>
        <dd className="num">{slot.activeCount}</dd>
        <dt>本轮用时</dt>
        <dd className="num">{hudElapsedLabel(slot.elapsedMs)}</dd>
        <dt>未读</dt>
        <dd className="num">{slot.unread}</dd>
        {slot.queued > 0 && (
          <>
            <dt>排队消息</dt>
            <dd className="num">{slot.queued}</dd>
          </>
        )}
      </dl>
      <div className="hud-popover__hint">
        {slot.taskId != null ? '单击打开对应会话' : '单击查看任务列表'}
      </div>
    </div>
  );
}

/**
 * Persistent Agent HUD: an ink capsule with one slot per role. Identity is
 * carried by the lucide glyph shape; status by ring colour + glyph badge +
 * text in the hover card. No glow, gradients, glass or emoji.
 *
 * P1-4 (presentation only, behaviour frozen): the detail card waits ≥250ms
 * before it appears and disappears the moment the pointer/focus leaves, so
 * crossing the rail no longer parks a floating card over the page. On chat
 * routes the card is placed inside the session-list column and never covers
 * the message column; switching routes always closes it.
 */
export function AgentHud({
  engine,
  routeKey,
}: {
  engine: EngineStatus | null;
  routeKey: string;
}) {
  const { config } = useHudConfig();
  const { slots, flights, markRead, countsError } = useHudData(engine, config.paperPlanes);
  const eventsStatus = useEngineEventsStatus();
  const [queued, setQueued] = useState<Partial<Record<HudAgentId, number>>>({});
  const [flashNonce, setFlashNonce] = useState<Record<HudAgentId, number>>({
    muse: 0,
    claude: 0,
    dsh: 0,
  });
  // Hovered / focused slot for the detail card. The card is rendered once,
  // fixed-positioned outside the rail (see hud.css): an absolutely-positioned
  // card inside the rail would be clipped by the rail's overflow.
  const [hovered, setHovered] = useState<{
    slot: HudSlot;
    queued: number;
    note?: string;
    top: number;
    left: number;
  } | null>(null);
  const showTimer = useRef<number | null>(null);

  const clearShowTimer = useCallback(() => {
    if (showTimer.current != null) {
      window.clearTimeout(showTimer.current);
      showTimer.current = null;
    }
  }, []);

  useEffect(() => clearShowTimer, [clearShowTimer]);

  // A route change means the user moved on: never leave the card floating
  // over the next page while the pointer is still parked on the rail.
  useEffect(() => {
    clearShowTimer();
    setHovered(null);
  }, [routeKey, clearShowTimer]);

  const slotNote = useCallback(
    (slot: HudSlot): string | undefined => {
      const notes: string[] = [];
      if (slot.id === 'muse' && countsError != null) {
        // Unread comes from `inbox` counters and the chat list, never from a
        // pull-to-read message window: a long history cannot freeze the badge.
        notes.push(`未读计数读取失败：${countsError}（显示的是上次读数）`);
      }
      if (config.paperPlanes && eventsStatus.state !== 'connected') {
        // Paper planes are driven by pushed wake events; without the live feed
        // there is no non-mutating way to see agent-to-agent traffic.
        notes.push('实时推送未连接：纸飞机暂停，未读仍按引擎计数轮询更新。');
      }
      return notes.length > 0 ? notes.join(' ') : undefined;
    },
    [countsError, config.paperPlanes, eventsStatus.state],
  );

  const showFor = useCallback(
    (slot: HudSlot, queueCount: number, el: HTMLElement, immediate = false) => {
      clearShowTimer();
      const reveal = () => {
        showTimer.current = null;
        const rect = el.getBoundingClientRect();
        const center = rect.top + rect.height / 2;
        // Keep the ~230px card inside the viewport.
        const top = Math.min(Math.max(center, 120), window.innerHeight - 120);
        // On chat routes the session-list column is wide enough to hold the
        // card, so the message column is never covered (P1-4). Elsewhere the
        // rail is the only left-hand band and the card hangs just beside it.
        let left = 104;
        const sidebar = document.getElementById('chat-sidebar-column');
        if (sidebar != null) {
          const sidebarRect = sidebar.getBoundingClientRect();
          if (sidebarRect.width >= 200) {
            left = Math.max(104, sidebarRect.right - 280 - 12);
          }
        }
        setHovered({ slot, queued: queueCount, note: slotNote(slot), top, left });
      };
      if (immediate) {
        reveal();
        return;
      }
      // 260ms: long enough that merely crossing the rail does not flash a card
      // over the page; keyboard focus still reveals immediately.
      showTimer.current = window.setTimeout(reveal, 260);
    },
    [clearShowTimer, slotNote],
  );

  const hideNow = useCallback(() => {
    clearShowTimer();
    setHovered(null);
  }, [clearShowTimer]);

  const onArrive = useCallback((agent: HudAgentId) => {
    setFlashNonce((current) => ({ ...current, [agent]: (current[agent] ?? 0) + 1 }));
  }, []);

  const onQueueChange = useCallback((counts: Partial<Record<HudAgentId, number>>) => {
    setQueued(counts);
  }, []);

  const openSlot = (slot: HudSlot) => {
    markRead(slot.id);
    if (slot.taskId != null) {
      navigate(`/tasks/${slot.taskId}`);
    } else {
      navigate('/tasks');
    }
  };

  return (
    <>
      <PaperPlaneLayer
        flights={flights}
        enabled={config.paperPlanes}
        onArrive={onArrive}
        onQueueChange={onQueueChange}
      />
      <nav className="hud" aria-label="Agent 状态侧栏">
        {slots.map((slot) => {
          const queueCount = queued[slot.id] ?? 0;
          const tipId = `hud-tip-${slot.id}`;
          return (
            <div
              className="hud-slot"
              key={slot.id}
              onMouseEnter={(event) => showFor(slot, queueCount, event.currentTarget)}
              onMouseLeave={hideNow}
              onFocus={(event) => showFor(slot, queueCount, event.currentTarget, true)}
              onBlur={hideNow}
            >
              <button
                type="button"
                className={`hud-slot__button hud-slot__button--${slot.state}`}
                data-hud-agent={slot.id}
                aria-label={slotAria({ ...slot, queued: queueCount })}
                aria-describedby={tipId}
                onClick={() => openSlot(slot)}
              >
                <svg className="hud-ring" viewBox="0 0 44 44" aria-hidden="true">
                  <circle className="hud-ring__track" cx="22" cy="22" r="20" />
                  <circle
                    className={`hud-ring__arc hud-ring__arc--${slot.state}`}
                    cx="22"
                    cy="22"
                    r="20"
                  />
                </svg>
                <span className="hud-slot__glyph" aria-hidden="true">
                  <AgentGlyph id={slot.id} size={24} />
                </span>
                {STATE_ICONS[slot.state] != null && (
                  <span
                    className={`hud-slot__state hud-slot__state--${slot.state}`}
                    aria-hidden="true"
                  >
                    {STATE_ICONS[slot.state]}
                  </span>
                )}
                {slot.unread > 0 && (
                  <span className="hud-slot__unread" aria-hidden="true">
                    {slot.unread > 99 ? '99+' : slot.unread}
                  </span>
                )}
                {queueCount > 0 && (
                  <span
                    className="hud-slot__queue"
                    aria-hidden="true"
                    title={`${queueCount} 条消息排队待发`}
                  >
                    <Mail size={9} strokeWidth={2.2} />
                  </span>
                )}
                {flashNonce[slot.id] > 0 && (
                  <span
                    key={flashNonce[slot.id]}
                    className="hud-slot__flash"
                    aria-hidden="true"
                  />
                )}
              </button>
            </div>
          );
        })}
      </nav>
      {hovered != null &&
        createPortal(
          <HudPopover
            id={`hud-tip-${hovered.slot.id}`}
            slot={{ ...hovered.slot, queued: hovered.queued }}
            note={hovered.note}
            top={hovered.top}
            left={hovered.left}
          />,
          document.body,
        )}
    </>
  );
}