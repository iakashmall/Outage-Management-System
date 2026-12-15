import { Pressable, Text, View } from 'react-native';
import { Icon } from '../ui/kit';
import { color } from '../ui/theme';
import { styles } from '../ui/appStyles';

// One chip in the header's action bar. `on` shows a status dot (green = on),
// `count` a small bubble, `danger` the red sign-out style.
export function HeaderAction({ label, icon, on, count, danger, onPress, disabled, accessibilityLabel }) {
  return (
    <Pressable
      style={({ pressed }) => [
        styles.action,
        on && styles.actionOn,
        danger && styles.actionDanger,
        pressed && styles.actionPressed,
        disabled && styles.actionDisabled,
      ]}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel || label}
    >
      {icon ? (
        <Icon name={icon} size={14} color={danger ? color.red : on ? color.green : on === false ? color.secondaryLabel : color.tint} style={{ marginRight: 5 }} />
      ) : on !== undefined && <View style={[styles.actionDot, on && styles.actionDotOn]} />}
      <Text style={[styles.actionText, danger && styles.actionTextDanger]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>
        {label}
      </Text>
      {count > 0 && (
        <View style={styles.actionCount}>
          <Text style={styles.actionCountText}>{count > 99 ? '99+' : count}</Text>
        </View>
      )}
    </Pressable>
  );
}
