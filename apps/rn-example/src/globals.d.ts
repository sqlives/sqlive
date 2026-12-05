// Hermes has these; React Native's types leave them out, and SQLive's sources (checked here
// through tsconfig paths) use them.
declare const performance: { now(): number };
declare function queueMicrotask(callback: () => void): void;
declare function setTimeout(callback: (...args: any[]) => void, ms?: number): number;
