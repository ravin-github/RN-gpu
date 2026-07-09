import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Polaroid, type PolaroidItem } from './Polaroid';

type Props = {
  items: PolaroidItem[];
  cellWidth: number;
  gap: number;
  /** extra space at the top of the scroll content (so row 1 clears the chrome) */
  topPad?: number;
  bottomPad?: number;
  onSelect?: (item: PolaroidItem) => void;
};

const TILTS = [-2, 1.5, -1, 2, -1.5, 1];

/** Vertical 3-column grid of developed polaroids, like the pico cam roll. */
export function PolaroidGrid({ items, cellWidth, gap, topPad = 0, bottomPad = 24, onSelect }: Props) {
  if (items.length === 0) {
    return (
      <View style={styles.empty}>
        <Text style={styles.emptyText}>No previews available</Text>
        <Text style={styles.emptyHint}>Pull down the island to snap one.</Text>
      </View>
    );
  }
  return (
    <ScrollView
      showsVerticalScrollIndicator={false}
      contentContainerStyle={[styles.content, { paddingTop: topPad, paddingBottom: bottomPad }]}
    >
      <View style={[styles.grid, { rowGap: gap }]}>
        {items.map((item, i) => (
          <Pressable
            key={item.id}
            onPress={() => onSelect?.(item)}
            style={{ width: cellWidth, alignItems: 'center', transform: [{ rotate: `${TILTS[i % TILTS.length]}deg` }] }}
          >
            <Polaroid item={item} width={cellWidth} />
          </Pressable>
        ))}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  empty: {
    flex: 1,
    minHeight: 240,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  emptyText: {
    color: 'rgba(255,255,255,0.85)',
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: 0.3,
    textAlign: 'center',
  },
  emptyHint: {
    color: 'rgba(255,255,255,0.55)',
    fontSize: 13,
    marginTop: 6,
    textAlign: 'center',
  },
  content: { paddingHorizontal: 0 },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
  },
});
