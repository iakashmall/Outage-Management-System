// Crew app design tokens: iOS-style look with the GridQ navy as the single
// tint colour.
//
// Source: the iOS system values in the Apple Maps / Apple Notes packs of
// github.com/Meliwat/awesome-ios-design-md (DESIGN.md + DESIGN-expo.md):
// surfaces #F2F2F7 / #E5E5EA, divider #C7C7CC, ink #000, semantic
// #34C759 / #FF9500 / #FF3B30, 4 pt spacing, radii 8/10/12/14/22,
// single soft shadows, Semibold (600) as the emphasis weight, 13 pt
// uppercase section headers, tabular figures for numbers, 44 pt targets.
// Not taken: Apple Maps' own identity (Maps Blue, cream map colours); the
// crew app keeps GridQ navy, and the map screen (CrewMap.js) is unchanged.
//
// Appearance only. Changing a value here changes how the app looks, never
// what it does. Status colours keep their meaning everywhere:
// red = error / danger / blocked, orange = queued / warning, green = done / on.
// Job severity colours are NOT here: they stay in NativeApp.jsx
// (severityColors) and match the dashboard.
//
// One deliberate deviation: secondary text. The pack uses #3C3C43 at 60 %
// (about #8A8A8E on white, 3.4:1). Crews read the app outdoors, so small
// secondary text uses Apple's accessible grey #6C6C70 (5:1) instead, and
// status text uses Apple's accessible (darker) red / orange / green.

export const color = {
  // Surfaces (iOS grouped style)
  background: '#F2F2F7', // surfaceGray: screen background
  surface: '#FFFFFF', // cardCanvas: cards, rows, bars
  fill: '#E5E5EA', // surfaceGray2: pills, chips, quiet buttons, tracks
  separator: '#C7C7CC', // divider

  // Text
  label: '#000000', // ink
  secondaryLabel: '#6C6C70', // see deviation note above
  tertiaryLabel: '#AEAEB2',

  // Brand tint (primary buttons, links, selected state)
  tint: '#1F3864', // GridQ navy
  tintFill: 'rgba(31,56,100,0.10)',
  onTint: '#FFFFFF',

  // Status: *System = iOS system colour (dots, fills, badges with white text
  // at bold weight), plain = accessible variant for text on light surfaces.
  redSystem: '#FF3B30',
  red: '#D70015',
  redFill: 'rgba(255,59,48,0.10)',
  orangeSystem: '#FF9500',
  orange: '#C93400',
  orangeFill: 'rgba(255,149,0,0.12)',
  greenSystem: '#34C759',
  green: '#248A3D',
  greenFill: 'rgba(52,199,89,0.12)',
  purple: '#8944AB',
  gray: '#C7C7CC', // off dots, empty tracks
};

// Pack radius scale: 8 primary buttons, 10 cards/fields, 12 info cards,
// 14 soft tiles, 22 pill buttons (full pill at 44 pt height).
export const radius = { button: 10, field: 10, card: 12, tile: 14, pill: 22 };

// Single soft shadows (pack "Card" and "Floating" levels). boxShadow needs the
// new architecture; where it is unsupported it is simply ignored.
export const shadow = {
  card: { boxShadow: '0px 2px 8px rgba(0,0,0,0.08)' },
  floating: { boxShadow: '0px 4px 12px rgba(0,0,0,0.12)' },
};

export const tabular = { fontVariant: ['tabular-nums'] };

// Grouped-list section header (pack sectionHdr).
export const sectionHeader = { color: '#6C6C70', fontSize: 13, fontWeight: '600', letterSpacing: 0.4 };
