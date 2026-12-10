// Small appearance-only building blocks for the crew app's iOS look.
// Nothing here owns data or behaviour: every press handler and
// accessibility prop is passed straight through to the Pressable.
import { Pressable, Text, View } from 'react-native';
import Animated, { useReducedMotion } from 'react-native-reanimated';
import Ionicons from '@expo/vector-icons/Ionicons';
import { color, barGlass } from './theme';

export const Icon = Ionicons;

// Press feedback: shrinks to 0.97 on press-in (120 ms ease-out, a CSS
// transition on the UI thread) and springs back on release. Reduced motion
// keeps the dim-free static look. `outerStyle` sizes the touch area (flex in
// a row); `style` is the visible card.
export function PressableScale({ style, outerStyle, children, ...props }) {
  const reduced = useReducedMotion();
  return (
    <Pressable style={outerStyle} {...props}>
      {({ pressed }) => (
        <Animated.View
          style={[
            style,
            {
              transform: [{ scale: pressed && !reduced ? 0.97 : 1 }],
              transitionProperty: 'transform',
              transitionDuration: 120,
              transitionTimingFunction: 'ease-out',
            },
          ]}
        >
          {typeof children === 'function' ? children({ pressed }) : children}
        </Animated.View>
      )}
    </Pressable>
  );
}

// iOS Settings-style rounded square with a white glyph.
export function IconTile({ name, tint = color.tint, size = 30 }) {
  return (
    <View style={{ width: size, height: size, borderRadius: size * 0.27, backgroundColor: tint, alignItems: 'center', justifyContent: 'center' }}>
      <Ionicons name={name} size={size * 0.6} color="#fff" />
    </View>
  );
}

// Tinted circle with a coloured glyph (stat tiles).
export function IconCircle({ name, tint = color.tint, fill, size = 32 }) {
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: fill || `${tint}1F`, alignItems: 'center', justifyContent: 'center' }}>
      <Ionicons name={name} size={size * 0.55} color={tint} />
    </View>
  );
}

// ---- Job-flow pieces (incident detail -> finish). Look only. ----

// iOS navigation bar: "< Back" on the left, a centred title, optional right
// slot. onBack is the caller's own handler.
export function NavBar({ title, backLabel = 'Back', onBack, right }) {
  return (
    <View style={{ height: 50, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, backgroundColor: barGlass, borderBottomWidth: 0.5, borderBottomColor: color.separator }}>
      <View style={{ flex: 1, alignItems: 'flex-start' }}>
        {onBack ? (
          <Pressable onPress={onBack} hitSlop={8} accessibilityRole="button" accessibilityLabel={backLabel}
            style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', paddingVertical: 6, paddingRight: 8, opacity: pressed ? 0.5 : 1 })}>
            <Ionicons name="chevron-back" size={26} color={color.tint} />
            <Text style={{ color: color.tint, fontSize: 17, marginLeft: -2 }}>{backLabel}</Text>
          </Pressable>
        ) : null}
      </View>
      <Text numberOfLines={1} style={{ color: color.label, fontSize: 17, fontWeight: '600', fontVariant: ['tabular-nums'], maxWidth: '50%' }}>{title}</Text>
      <View style={{ flex: 1, alignItems: 'flex-end', paddingRight: 8 }}>{right}</View>
    </View>
  );
}

// Card header used by every step card: icon tile, title, optional subtitle,
// optional right accessory (step counter, badge).
export function CardHeader({ icon, tint = color.tint, title, subtitle, right }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      {icon ? <IconTile name={icon} tint={tint} size={34} /> : null}
      <View style={{ flex: 1 }}>
        <Text style={{ color: color.label, fontSize: 17, fontWeight: '600', letterSpacing: -0.2 }}>{title}</Text>
        {subtitle ? <Text style={{ color: color.secondaryLabel, fontSize: 13, marginTop: 1 }}>{subtitle}</Text> : null}
      </View>
      {right}
    </View>
  );
}

// Round iOS checkmark (filled when on).
export function CheckCircle({ on, tint = color.tint, size = 26 }) {
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, borderWidth: on ? 0 : 2, borderColor: color.separator, backgroundColor: on ? tint : 'transparent', alignItems: 'center', justifyContent: 'center' }}>
      {on ? <Ionicons name="checkmark" size={size * 0.68} color="#fff" /> : null}
    </View>
  );
}

// Segmented progress bar: `count` segments, the first `done` filled.
export function SegmentBar({ count, done, tint = color.tint }) {
  return (
    <View style={{ flexDirection: 'row', gap: 4 }}>
      {Array.from({ length: count }, (_, i) => (
        <View key={i} style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: i < done ? tint : color.fill }} />
      ))}
    </View>
  );
}

// Small capsule label (step counters, "3 of 5").
export function Capsule({ text, tint = color.tint, fill }) {
  return (
    <View style={{ borderRadius: 11, paddingHorizontal: 9, paddingVertical: 3, backgroundColor: fill || `${tint}1F` }}>
      <Text style={{ color: tint, fontSize: 12, fontWeight: '700', fontVariant: ['tabular-nums'] }}>{text}</Text>
    </View>
  );
}

// Horizontal job status tracker. `steps` = [{ key, label, icon }],
// `current` = index of the job's present step (-1 none).
export function StatusTracker({ steps, current, tint = color.tint }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'flex-start' }}>
      {steps.map((st, i) => {
        const done = i < current;
        const now = i === current;
        const dot = done ? color.greenSystem : now ? tint : color.fill;
        return (
          <View key={st.key} style={{ flex: 1, alignItems: 'center' }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', alignSelf: 'stretch' }}>
              <View style={{ flex: 1, height: 3, borderRadius: 2, backgroundColor: i === 0 ? 'transparent' : i <= current ? color.greenSystem : color.fill }} />
              <View style={{ width: now ? 30 : 24, height: now ? 30 : 24, borderRadius: 15, backgroundColor: dot, alignItems: 'center', justifyContent: 'center' }}>
                <Ionicons name={done ? 'checkmark' : st.icon} size={now ? 16 : 13} color={done || now ? '#fff' : color.secondaryLabel} />
              </View>
              <View style={{ flex: 1, height: 3, borderRadius: 2, backgroundColor: i === steps.length - 1 ? 'transparent' : i < current ? color.greenSystem : color.fill }} />
            </View>
            <Text numberOfLines={2} style={{ marginTop: 5, textAlign: 'center', fontSize: 10.5, lineHeight: 13, fontWeight: now ? '700' : '500', color: now ? tint : done ? color.label : color.secondaryLabel }}>{st.label}</Text>
          </View>
        );
      })}
    </View>
  );
}

// One row of an inset grouped list with an icon tile and chevron. Every
// press/disabled prop is the caller's.
export function ListRow({ icon, tint = color.tint, label, detail, onPress, disabled, last, destructive, accessory }) {
  return (
    <Pressable onPress={onPress} disabled={disabled} accessibilityRole="button" accessibilityLabel={label}
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 12, paddingLeft: 14, minHeight: 52, backgroundColor: pressed ? color.fill : color.surface, opacity: disabled ? 0.45 : 1 })}>
      <IconTile name={icon} tint={tint} size={30} />
      <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, alignSelf: 'stretch', paddingVertical: 12, paddingRight: 12, borderBottomWidth: last ? 0 : 0.5, borderBottomColor: color.separator }}>
        <View style={{ flex: 1 }}>
          <Text style={{ color: destructive ? color.red : color.label, fontSize: 16 }}>{label}</Text>
          {detail ? <Text style={{ color: color.secondaryLabel, fontSize: 13, marginTop: 1 }}>{detail}</Text> : null}
        </View>
        {accessory}
        <Ionicons name="chevron-forward" size={18} color={color.tertiaryLabel} />
      </View>
    </Pressable>
  );
}

// Coloured inline alert (warning / error / info / success) with an icon.
export function Callout({ tone = 'warning', title, children, style }) {
  const t = {
    warning: { fg: color.orange, bg: color.orangeFill, icon: 'alert-circle' },
    error: { fg: color.red, bg: color.redFill, icon: 'close-circle' },
    info: { fg: color.tint, bg: color.tintFill, icon: 'information-circle' },
    success: { fg: color.green, bg: color.greenFill, icon: 'checkmark-circle' },
  }[tone];
  return (
    <View style={[{ flexDirection: 'row', gap: 10, backgroundColor: t.bg, borderRadius: 12, padding: 12 }, style]}>
      <Ionicons name={t.icon} size={20} color={t.fg} style={{ marginTop: 0 }} />
      <View style={{ flex: 1, gap: 8 }}>
        {title ? <Text style={{ color: t.fg, fontSize: 15, fontWeight: '700' }}>{title}</Text> : null}
        {typeof children === 'string' ? <Text style={{ color: t.fg, fontSize: 14, fontWeight: '600', lineHeight: 19 }}>{children}</Text> : children}
      </View>
    </View>
  );
}
