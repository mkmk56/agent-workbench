/**
 * Agent Workbench brand theme for Astryx.
 *
 * This module is the single source of truth for both the static CSS build
 * (scripts/build-theme.mjs) and the renderer's Theme provider. The generated
 * CSS is loaded as a normal stylesheet; `__built` keeps Astryx from injecting
 * a <style> element at runtime, which would conflict with the app CSP.
 */
import { defineTheme } from '@astryxdesign/core/theme';
import { neutralTheme } from '@astryxdesign/theme-neutral';
import { createElement } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Calendar,
  Check,
  CheckCircle,
  CheckRead,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  CloseCircle,
  Copy,
  EyeOff,
  Filter,
  InfoCircle,
  Menu,
  Microphone,
  MoreH,
  Search,
  SortV,
  SquareArrowRightUp,
  Stop,
  Upload,
  X,
} from 'reicon-react';

/**
 * Astryx resolves the glyphs baked into its own components (Banner status
 * icons, the input clear button, table and menu affordances) through the
 * active theme's semantic icon registry. The neutral base theme fills that
 * registry with lucide-react nodes, so those internal glyphs would still paint
 * `class="lucide ..."` at runtime even though the app itself no longer imports
 * Lucide. Override every semantic key with a Reicon equivalent.
 *
 * Four keys have no faithful Reicon counterpart and keep the base theme's
 * glyph (none is reachable through the Astryx components this app renders):
 * chevronsLeft, chevronsRight, viewColumns, wrench.
 *
 * `size: '1em'` matches the base registry: Astryx's <Icon> wrapper sets the
 * font size per slot, and the glyph inherits it.
 */
const semanticIcons = (() => {
  const icon = (Component) =>
    createElement(Component, { size: '1em', 'aria-hidden': true });
  return {
    close: icon(X),
    chevronDown: icon(ChevronDown),
    chevronLeft: icon(ChevronLeft),
    chevronRight: icon(ChevronRight),
    check: icon(Check),
    success: icon(CheckCircle),
    error: icon(CloseCircle),
    warning: icon(AlertTriangle),
    info: icon(InfoCircle),
    calendar: icon(Calendar),
    clock: icon(Clock),
    externalLink: icon(SquareArrowRightUp),
    menu: icon(Menu),
    moreHorizontal: icon(MoreH),
    search: icon(Search),
    upload: icon(Upload),
    arrowUp: icon(ArrowUp),
    arrowDown: icon(ArrowDown),
    arrowsUpDown: icon(SortV),
    funnel: icon(Filter),
    eyeSlash: icon(EyeOff),
    copy: icon(Copy),
    checkDouble: icon(CheckRead),
    stop: icon(Stop),
    microphone: icon(Microphone),
  };
})();

const UI_FONT =
  '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif';
const MONO_FONT =
  '"Cascadia Code", "Cascadia Mono", "JetBrains Mono", Consolas, "SFMono-Regular", monospace';

export function createBrandTheme() {
  const theme = defineTheme({
    name: 'agent-workbench',
    extends: neutralTheme,
    icons: semanticIcons,
    tokens: {
      /* Matte Black (VISUAL_SCHEME.md §4): cold silver-gray accent, no
       * identity colours (decision A), desaturated semantics. Pairs are
       * [light (paper-white variant), dark]. */
      '--color-accent': ['#5F656E', '#C5CBD3'],
      '--color-accent-muted': ['#EDEAE2', '#1D2024'],
      '--color-on-accent': ['#F5F3EE', '#101214'],
      '--color-neutral': ['rgba(30, 33, 38, 0.06)', 'rgba(245, 243, 238, 0.08)'],

      '--color-background-body': ['#F5F3EE', '#090A0B'],
      '--color-background-surface': ['#FFFFFF', '#141619'],
      '--color-background-card': ['#FFFFFF', '#141619'],
      '--color-background-popover': ['#FFFFFF', '#151719'],
      '--color-background-muted': ['#EDEAE2', '#191C20'],
      '--color-background-inverted': ['#1E2126', '#F2F3F4'],
      '--color-overlay': ['rgba(30, 33, 38, 0.48)', 'rgba(0, 0, 0, 0.62)'],
      '--color-overlay-hover': ['rgba(30, 33, 38, 0.04)', 'rgba(245, 243, 238, 0.05)'],
      '--color-overlay-pressed': ['rgba(30, 33, 38, 0.08)', 'rgba(245, 243, 238, 0.09)'],

      '--color-text-primary': ['#1E2126', '#F2F3F4'],
      '--color-text-secondary': ['#5F656E', '#9298A1'],
      '--color-text-disabled': ['#8A8F98', '#4B5159'],
      '--color-text-accent': ['#5F656E', '#E0E4E9'],
      '--color-icon-primary': ['#1E2126', '#F2F3F4'],
      '--color-icon-secondary': ['#5F656E', '#9298A1'],
      '--color-icon-disabled': ['#8A8F98', '#4B5159'],
      '--color-icon-accent': ['#5F656E', '#C5CBD3'],
      '--color-border': ['#D8D5CC', '#292D32'],
      '--color-border-emphasized': ['#BFBBB0', '#383D44'],
      '--color-track': ['#D8D5CC', '#292D32'],
      '--color-skeleton': ['#D8D5CC', '#292D32'],
      '--color-shadow': ['rgba(30, 33, 38, 0.10)', 'rgba(0, 0, 0, 0.30)'],

      '--color-info': ['#6B8CA8', '#6B8CA8'],
      '--color-info-muted': ['#E8EFF3', '#1C2833'],
      '--color-on-info': ['#F5F3EE', '#101214'],
      '--color-success': ['#4A7D64', '#5A9A7A'],
      '--color-success-muted': ['#E3F1EA', '#1F3A2F'],
      '--color-on-success': ['#F5F3EE', '#101214'],
      /* Semantic positive accent (GUI visual upgrade 2026-11-23): the vivid
       * green from the user's approved reference image (Live badge, +32%,
       * chart). Dark value #28D070 measured from the reference; light value
       * deepened so text clears WCAG AA on paper (6.3:1 on --bg). Use ONLY
       * for Live status / positive change / positive chart lines — never as
       * decoration or brand colour. Distinct from desaturated --color-success.
       * Badge backgrounds reuse --color-success-muted. */
      '--color-accent-positive': ['#166534', '#28D070'],
      '--color-warning': ['#B98A3E', '#C99A4B'],
      '--color-warning-muted': ['#FCF0DC', '#3A2E1B'],
      '--color-on-warning': ['#1E2126', '#101214'],
      '--color-error': ['#A85A52', '#A85A52'],
      '--color-error-muted': ['#F9E5E2', '#3A2321'],
      '--color-on-error': ['#F5F3EE', '#101214'],

      '--color-background-green': ['#E3F1EA', '#1F3A2F'],
      '--color-border-green': ['#4A7D64', '#5A9A7A'],
      '--color-icon-green': ['#4A7D64', '#5A9A7A'],
      '--color-text-green': ['#2F5D46', '#5A9A7A'],
      '--color-background-yellow': ['#FCF0DC', '#3A2E1B'],
      '--color-border-yellow': ['#B98A3E', '#C99A4B'],
      '--color-icon-yellow': ['#B98A3E', '#C99A4B'],
      '--color-text-yellow': ['#8A5E14', '#C99A4B'],
      '--color-background-red': ['#F9E5E2', '#3A2321'],
      '--color-border-red': ['#A85A52', '#A85A52'],
      '--color-icon-red': ['#A85A52', '#A85A52'],
      /* Dark red text is lightened vs #A85A52 (3.80:1) for WCAG AA (5.60:1). */
      '--color-text-red': ['#8F443C', '#C07A72'],
      /* Chat-bubble identity colours: the ONLY override of decision A.
       * Pairs are [light, dark].
       *
       * 2026-11-25 (user changed their mind on the 2026-11-18 grill Q2/Q4
       * answer): light agent bubbles are no longer a transparent blend — the
       * user could not see bubbles at all in light mode. Every party now has a
       * light fill + hairline border, the user's own message keeps its white
       * panel, and the dark values are untouched.
       *
       * Light fills are warm/cool washes on the paper --bg #F5F3EE (1.09-1.15
       * fill contrast, 1.47-1.56 border contrast) so the boundary is readable
       * without turning the bubbles into coloured cards. Light names are the
       * dark hues deepened until every text use clears WCAG AA on the new
       * fills: name 5.45:1+ on its fill, 6.12:1+ on --bg, body text 12.6:1+,
       * muted text 4.57:1+ (measured 2026-11-25, see
       * docs/design/PHASE_A_IMPLEMENTATION.md §6). The dark #C08A6B / #7E96AC
       * would be 2.9:1 / 2.8:1 on these fills and are used in dark only.
       * Avatars stay ink tiles (white glyph PNGs cannot be recoloured per
       * agent). */
      '--color-bubble-muse-fill': ['#E9E3D6', '#1B1D20'],
      '--color-bubble-muse-border': ['#D1C9B6', '#2E3237'],
      '--color-bubble-muse-name': ['#333A43', '#C5CBD3'],
      '--color-bubble-claude-fill': ['#F7E3D2', '#241D19'],
      '--color-bubble-claude-border': ['#E0BFA3', '#5C4436'],
      '--color-bubble-claude-name': ['#8A4A2B', '#C08A6B'],
      '--color-bubble-dsh-fill': ['#E2EBF3', '#1A1F26'],
      '--color-bubble-dsh-border': ['#B6C8D9', '#3D4E5E'],
      '--color-bubble-dsh-name': ['#2F556E', '#7E96AC'],
      '--color-bubble-user-fill': ['#FFFFFF', '#202226'],
      '--color-bubble-user-border': ['#D8D5CC', '#34383E'],
      '--color-bubble-user-name': ['#1E2126', '#9AA0A8'],
      /* No orange family: Signal Orange is removed (VISUAL_SCHEME.md).
       * No purple/blue identity families: decision A, identity is glyph +
       * name + tag, never colour — except chat bubbles (user decision
       * 2026-11-18, grill Q2/Q4): see --color-bubble-* tokens above.
       * Nothing in gui/src referenced them. */

      '--radius-none': '0px',
      '--radius-inner': '6px',
      '--radius-element': '8px',
      '--radius-container': '12px',
      '--radius-page': '12px',
      /* Card radius for the new card language (recent-session cards, settings
       * cards): matches --radius-xl in brand.css. */
      '--radius-card': '16px',
      '--radius-chat': '12px',
      '--radius-full': '9999px',

      '--font-family-body': UI_FONT,
      '--font-family-heading': UI_FONT,
      '--font-family-code': MONO_FONT,
      /* Type scale (GUI visual upgrade 2026-11-23, P1-2): 9 steps -> 5.
       * title 24 = 2xl, heading 20 = xl; md 14 fills below lg.
       * NOTE: --font-size-sm/xs deliberately NOT defined (2026-11-24):
       * Astryx owns those names (sm 12 / xs 10); use brand.css
       * --font-size-secondary (13) / --font-size-meta (12) instead.
       * --font-size-lg (16px) stays for Astryx internals; app pages converge
       * on the five steps above and stop using 10/11px for semantic text. */
      '--font-size-md': '0.875rem',
      '--font-size-lg': '1rem',
      '--font-size-xl': '1.25rem',
      '--font-size-2xl': '1.5rem',
      '--font-size-3xl': '2rem',
    },
  });

  // Static theme: CSS is generated at build time and loaded as a stylesheet.
  theme.__built = true;
  return theme;
}

export const brandTheme = createBrandTheme();
