import { PressHighlight as Pressable } from "@/components/ui/press-highlight";
import { useCallback, useState, type ComponentType, type ReactNode, type Ref } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { HEADER_INNER_HEIGHT, HEADER_INNER_HEIGHT_MOBILE } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { DensityIcon } from "@/components/ui/density-icon";
import { Shortcut } from "@/components/ui/shortcut";
import { density, densityIconBox } from "@/styles/density";
import type { ShortcutKey } from "@/utils/format-shortcut";

type SidebarHeaderRowVariant = "header" | "compact" | "inline";

export type SidebarRowIcon = ComponentType<{ size: number; color: string }>;

interface SidebarHeaderRowProps {
  icon: SidebarRowIcon | null;
  label: string;
  onPress: () => void;
  isActive?: boolean;
  testID?: string;
  nativeID?: string;
  accessibilityLabel?: string;
  /**
   * "header" (default): a sidebar-height row with its own bottom separator —
   * the lone header at the top of a sidebar (settings "Back to workspace").
   * "compact": a row with no separator, for entries that
   * sit in a header group whose wrapper owns the single divider.
   * "inline": a full-width row with no inset, for a row inside a padded container such as the
   * sidebar footer.
   */
  variant?: SidebarHeaderRowVariant;
  /** Shown in the right slot while the row is hovered, when `trailing` is not set. */
  shortcutKeys?: ShortcutKey[][] | null;
  /**
   * The right slot. A sibling of the row's button, never inside it (web cannot nest buttons). A
   * press on the slot presses the row; a button inside it presses on its own.
   */
  trailing?: ReactNode;
  rowRef?: Ref<View>;
}

export function SidebarHeaderRow({
  icon,
  label,
  onPress,
  isActive = false,
  testID,
  nativeID,
  accessibilityLabel,
  variant = "header",
  shortcutKeys = null,
  trailing,
  rowRef,
}: SidebarHeaderRowProps) {
  const feedback = useHeaderRowFeedback(isActive, shortcutKeys, trailing);
  const iconSize = variant === "header" ? "md" : "sm";

  return (
    <View ref={rowRef} collapsable={false} style={getContainerStyle(variant)}>
      <View
        style={feedback.rowStyle}
        onPointerEnter={feedback.onPointerEnter}
        onPointerLeave={feedback.onPointerLeave}
      >
        <Pressable
          onPress={onPress}
          onPressIn={feedback.onPressIn}
          onPressOut={feedback.onPressOut}
          testID={testID}
          nativeID={nativeID}
          accessible
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel ?? label}
          accessibilityState={isActive ? SELECTED_STATE : undefined}
          aria-selected={isActive}
          style={feedback.buttonStyle}
        >
          {icon ? (
            <DensityIcon icon={icon} size={iconSize} color={feedback.iconColor} />
          ) : (
            <View style={variant === "header" ? styles.iconSpacer : styles.iconSpacerCompact} />
          )}
          <Text style={feedback.labelStyle}>{label}</Text>
        </Pressable>
        {feedback.right === null ? null : (
          <Pressable
            onPress={onPress}
            onPressIn={feedback.onPressIn}
            onPressOut={feedback.onPressOut}
            accessible={false}
            focusable={false}
            style={styles.trailing}
          >
            {feedback.right}
          </Pressable>
        )}
      </View>
    </View>
  );
}

function useHeaderRowFeedback(
  isActive: boolean,
  shortcutKeys: ShortcutKey[][] | null,
  trailing: ReactNode,
) {
  const [isHovered, setIsHovered] = useState(false);
  const onPointerEnter = useCallback(() => setIsHovered(true), []);
  const onPointerLeave = useCallback(() => setIsHovered(false), []);
  // Sibling press targets share the pressed fill on rows with trailing content.
  const [isPressed, setIsPressed] = useState(false);
  const onPressIn = useCallback(() => setIsPressed(true), []);
  const onPressOut = useCallback(() => setIsPressed(false), []);

  if (isWeb && !shortcutKeys && trailing == null) {
    return {
      rowStyle: [styles.row, isActive && styles.rowHighlighted, styles.rowWebFeedback(isActive)],
      labelStyle: [styles.label, styles.inheritWebColor],
      buttonStyle: [styles.button, styles.inheritWebColor],
      iconColor: "currentColor" as const,
      right: null,
    };
  }
  const highlighted = isHovered || isActive;
  const shortcut = shortcutKeys && isHovered ? <Shortcut chord={shortcutKeys} /> : null;
  return {
    rowStyle: [styles.row, highlighted && styles.rowHighlighted, isPressed && styles.rowPressed],
    labelStyle: [styles.label, highlighted && styles.labelHighlighted],
    buttonStyle: styles.button,
    iconColor: highlighted ? ("foreground" as const) : ("foregroundMuted" as const),
    onPointerEnter,
    onPointerLeave,
    onPressIn,
    onPressOut,
    right: trailing ?? shortcut,
  };
}

const SELECTED_STATE = { selected: true } as const;

const styles = StyleSheet.create((theme) => ({
  container: {
    height: {
      xs: HEADER_INNER_HEIGHT_MOBILE,
      md: HEADER_INNER_HEIGHT,
    },
    paddingHorizontal: theme.spacing[2],
    justifyContent: "center",
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    userSelect: "none",
  },
  containerCompact: {
    paddingHorizontal: theme.spacing[2],
    justifyContent: "center",
    userSelect: "none",
  },
  containerInline: {
    width: "100%",
    justifyContent: "center",
    userSelect: "none",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    // Same row geometry as the settings sidebar items. Shorter than the header
    // strip so the hover highlight clears the strip's bottom separator.
    minHeight: density.tightRowHeight,
    borderRadius: theme.borderRadius.lg,
  },
  rowHighlighted: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  rowWebFeedback: (isActive: boolean) => ({
    _web: {
      color: isActive ? theme.colors.foreground : theme.colors.foregroundMuted,
      _hover: {
        backgroundColor: theme.colors.surfaceSidebarHover,
        color: theme.colors.foreground,
      },
      _active: { backgroundColor: theme.colors.surfaceSidebarSelected },
    },
  }),
  // The workspace rows' pressed fill.
  rowPressed: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  button: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: density.tightRowHeight,
    paddingVertical: theme.spacing[1],
    // Match the project rows' inner padding so the icons align on one vertical
    // edge with the list below.
    paddingHorizontal: theme.spacing[2],
  },
  iconSpacer: { width: densityIconBox("md"), height: densityIconBox("md") },
  iconSpacerCompact: { width: densityIconBox("sm"), height: densityIconBox("sm") },
  label: {
    flexShrink: 1,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
  inheritWebColor: { _web: { color: "inherit" } },
  labelHighlighted: {
    color: theme.colors.foreground,
  },
  trailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingRight: theme.spacing[2],
  },
}));

function getContainerStyle(variant: SidebarHeaderRowVariant) {
  switch (variant) {
    case "header":
      return styles.container;
    case "compact":
      return styles.containerCompact;
    case "inline":
      return styles.containerInline;
  }
}
