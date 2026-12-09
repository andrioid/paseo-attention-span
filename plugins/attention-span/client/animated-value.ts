import { useState } from "react";
import { Animated } from "react-native";

// React Native's own useAnimatedValue isn't in react-native-web, which Paseo's web and desktop apps run on.
export function useAnimatedValue(initial: number): Animated.Value {
  const [value] = useState(() => new Animated.Value(initial));
  return value;
}
