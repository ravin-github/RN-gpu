import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { StyleSheet, Text, View, type ImageSourcePropType } from 'react-native';
import { colors, serif } from '../theme';

export type PolaroidPhoto =
  | { kind: 'uri'; uri: string }
  | { kind: 'placeholder'; tint: [string, string] };

export type PolaroidItem = {
  id: string;
  photo: PolaroidPhoto;
  caption?: string;
};

type Props = {
  item: PolaroidItem;
  width: number;
  /** 0 = blank/undeveloped, 1 = fully developed. Defaults to 1. */
  develop?: number;
  /** Bottom border height as a fraction of width. Defaults to 0.22. */
  bottomRatio?: number;
};

/**
 * A single instant photo: white stock, square image window, a thick bottom
 * border, and an optional hand-written caption. `develop` fades the image in
 * from blank white (the "developing" effect).
 */
export function Polaroid({ item, width, develop = 1, bottomRatio = 0.22 }: Props) {
  const pad = width * 0.075;
  const photo = width - pad * 2;
  const bottom = width * bottomRatio;

  return (
    <View
      style={[
        styles.card,
        { width, paddingTop: pad, paddingHorizontal: pad, paddingBottom: bottom },
      ]}
    >
      <View style={[styles.window, { width: photo, height: photo }]}>
        {item.photo.kind === 'uri' ? (
          <Image
            source={{ uri: item.photo.uri } as ImageSourcePropType}
            style={StyleSheet.absoluteFill}
            contentFit="cover"
          />
        ) : (
          <LinearGradient
            colors={item.photo.tint}
            start={{ x: 0, y: 0 }}
            end={{ x: 1, y: 1 }}
            style={StyleSheet.absoluteFill}
          />
        )}
        {/* developing wash — opaque white that fades away as develop -> 1 */}
        {develop < 1 && (
          <View
            style={[styles.develop, { opacity: 1 - develop }]}
            pointerEvents="none"
          />
        )}
      </View>
      {item.caption ? (
        <Text
          style={[styles.caption, { fontSize: bottom * 0.42 }]}
          numberOfLines={1}
        >
          {item.caption}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.paper,
    borderRadius: 4,
    shadowColor: colors.shadow,
    shadowOpacity: 0.28,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  },
  window: {
    backgroundColor: colors.paperEdge,
    overflow: 'hidden',
  },
  develop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: '#F7F5EF',
  },
  caption: {
    fontFamily: serif,
    color: colors.ink,
    textAlign: 'center',
    marginTop: 8,
    transform: [{ rotate: '-2deg' }],
  },
});
