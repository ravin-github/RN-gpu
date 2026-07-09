import { StyleSheet, Text, View } from 'react-native';
import { colors, serif } from '../theme';

/** The playful "pico / cam" wordmark stacked, as on the camera body. */
export function PicoLogo({ scale = 1 }: { scale?: number }) {
  return (
    <View style={styles.wrap} pointerEvents="none">
      {/* <Text style={[styles.pico, { fontSize: 30 * scale }]}>pico</Text> */}
      <Text style={[styles.cam, { fontSize: 15 * scale, marginTop: -6 * scale }]}>
        cam
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { alignItems: 'center' },
  pico: {
    fontFamily: serif,
    fontWeight: '700',
    fontStyle: 'italic',
    color: colors.white,
    letterSpacing: 0.5,
  },
  cam: {
    fontFamily: serif,
    fontWeight: '700',
    fontStyle: 'italic',
    color: colors.white,
    letterSpacing: 3,
  },
});
