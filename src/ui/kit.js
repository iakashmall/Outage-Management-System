// Small appearance-only building blocks for the crew app's iOS look.
// Nothing here owns data or behaviour: every press handler and
// accessibility prop is passed straight through to the Pressable.
import { Pressable, View } from 'react-native';
import Animated, { useReducedMotion } from 'react-native-reanimated';
import Ionicons from '@expo/vector-icons/Ionicons';
import { color } from './theme';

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
