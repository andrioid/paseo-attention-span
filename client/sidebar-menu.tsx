import { type IconName } from "./icons";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useState } from "react";
import { Modal, Pressable, ScrollView, Text, useWindowDimensions, View } from "react-native";
import { Dialog } from "./sheet";
import { TablerIcon, useHover, useStyles } from "./ui";

export type Anchor = { right: number; top: number; bottom: number };

export function atTrigger(trigger: View | null, open: (anchor: Anchor) => void) {
  trigger?.measureInWindow((x, y, width, height) => open({ right: x + width, top: y, bottom: y + height }));
}

// On desktop the transparent layer catches outside clicks and Escape. Keep the menu
// against the trigger, flipping above it when there is more space there.
export function SidebarMenu({ anchor, title, back, onClose, children }: { anchor: Anchor; title: string; back?: () => void; onClose: () => void; children: ReactNode }) {
  const { c, compact, row } = useStyles();
  const screen = useWindowDimensions();
  if (compact)
    return (
      <Dialog title={title} onClose={onClose}>
        {back ? <MenuItem icon="chevronLeft" label="Back" onPress={back} /> : null}
        <View style={{ gap: 4 }}>{children}</View>
      </Dialog>
    );
  const width = Math.min(286, screen.width - 16);
  const left = Math.max(8, Math.min(anchor.right - width, screen.width - width - 8));
  const below = screen.height - anchor.bottom - 14,
    above = anchor.top - 14;
  const flip = below < 366 && above > below;
  return (
    <Modal transparent visible onRequestClose={onClose}>
      <Pressable accessible={false} onPress={onClose} style={{ flex: 1 }} />
      <View
        accessibilityLabel={title}
        style={{
          position: "absolute",
          left,
          width,
          ...(flip ? { bottom: screen.height - anchor.top + 6 } : { top: anchor.bottom + 6 }),
          maxHeight: flip ? above : below,
          backgroundColor: c.surface1,
          borderRadius: 12,
          borderColor: c.border,
          borderWidth: 1,
          shadowColor: "#000",
          shadowOpacity: 0.24,
          shadowRadius: 14,
          shadowOffset: { width: 0, height: 5 },
        }}
      >
        <View style={[row, { paddingLeft: back ? 6 : 14, paddingRight: 6, paddingTop: 6, paddingBottom: 3, gap: 4 }]}>
          {back ? <MenuIcon icon="chevronLeft" label="Back" onPress={back} /> : null}
          <Text numberOfLines={2} style={{ color: c.foreground, fontSize: 14, fontWeight: "600", flex: 1 }}>
            {title}
          </Text>
          <MenuIcon icon="close" label="Close sidebar menu" onPress={onClose} />
        </View>
        <ScrollView keyboardShouldPersistTaps="handled" style={{ flexShrink: 1 }} contentContainerStyle={{ paddingHorizontal: 6, paddingBottom: 7, gap: 2 }}>
          {children}
        </ScrollView>
      </View>
    </Modal>
  );
}

function MenuIcon({ icon, label, onPress }: { icon: IconName; label: string; onPress: () => void }) {
  const { c } = useStyles();
  const { hover, hovered } = useHover();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} {...hover} style={{ padding: 7, borderRadius: 6, backgroundColor: hovered ? c.surface2 : "transparent" }}>
      <TablerIcon name={icon} size={16} color={c.foregroundMuted} />
    </Pressable>
  );
}

export function MenuItem({
  icon,
  children,
  label,
  onPress,
  checked,
  more,
  count,
  disabled,
}: {
  icon?: IconName;
  children?: ReactNode;
  label: string;
  onPress: () => void;
  checked?: boolean;
  more?: boolean;
  count?: number;
  disabled?: boolean;
}) {
  const { c, row, compact } = useStyles();
  const { hover, hovered } = useHover();
  const [focus, setFocus] = useState(false);
  return (
    <Pressable
      {...hover}
      accessibilityLabel={label}
      accessibilityRole={checked === undefined ? "button" : "checkbox"}
      accessibilityState={{ checked, disabled }}
      aria-checked={checked}
      disabled={disabled}
      onPress={onPress}
      onFocus={() => setFocus(true)}
      onBlur={() => setFocus(false)}
      style={({ pressed }) => [
        row,
        {
          minHeight: compact ? 44 : 34,
          borderRadius: 7,
          paddingVertical: 6,
          paddingHorizontal: 9,
          gap: 10,
          opacity: disabled ? 0.5 : 1,
          backgroundColor: hovered || pressed || focus ? c.surface2 : "transparent",
        },
      ]}
    >
      <TablerIcon name={checked === undefined ? (icon ?? "square") : checked ? "squareCheck" : "square"} color={checked ? c.statusSuccess : c.foregroundMuted} size={16} />
      {children ?? <Text style={{ flex: 1, color: c.foreground, fontSize: 14, lineHeight: 19 }}>{label}</Text>}
      {count ? <Text style={{ fontSize: 12, color: c.foregroundMuted }}>{count}</Text> : null}
      {more ? <TablerIcon name="chevronRight" size={15} color={c.foregroundMuted} /> : null}
    </Pressable>
  );
}

export function MenuField({ value, onChangeText, placeholder }: { value: string; onChangeText: (v: string) => void; placeholder: string }) {
  const { c } = useStyles();
  const [focused, focus] = useState(false);
  return (
    <TextInput
      value={value}
      onChangeText={onChangeText}
      placeholder={placeholder}
      accessibilityLabel={placeholder}
      placeholderTextColor={c.foregroundMuted}
      onFocus={() => focus(true)}
      onBlur={() => focus(false)}
      style={{
        backgroundColor: c.surface0,
        borderColor: focused ? c.foregroundMuted : c.border,
        borderWidth: 1,
        color: c.foreground,
        fontSize: 13,
        paddingHorizontal: 10,
        paddingVertical: 8,
        marginHorizontal: 5,
        marginVertical: 5,
        borderRadius: 7,
      }}
    />
  );
}

export function MenuDetail({ children }: { children: ReactNode }) {
  const { muted } = useStyles();
  return <Text style={[muted, { marginHorizontal: 8, lineHeight: 17, marginBottom: 5 }]}>{children}</Text>;
}
