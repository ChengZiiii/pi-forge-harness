/* Editor declarations for the statically compiled authoring subset. These functions are
 * declarations only: the authoring compiler never imports or runs a user's module. */
import type { Group, Program, Step, ValueType } from "./data.js";

declare const referenceType: unique symbol;
export type Ref<T> = string & { readonly [referenceType]: T };
export type StepDeclaration<T = unknown> = Step & { readonly result: Ref<T> };
export type Limits = Program["limits"];
export declare function ref<T>(name: string): Ref<T>;
export declare function stage<T>(id: string, mode: Group["mode"], group: string, args: Record<string, Ref<unknown>>): StepDeclaration<T>;
export declare function check(id: string, name: string): StepDeclaration<{ ok: boolean }>;
export declare function ask<T>(id: string, name: string): StepDeclaration<T>;
export declare function conditional<T>(id: string, test: Ref<boolean>, then: StepDeclaration<T>[], otherwise: StepDeclaration<T>[]): StepDeclaration<T>;
export declare function repeat<T>(id: string, max: number, body: StepDeclaration<T>[], until: Ref<boolean>): StepDeclaration<T>;
export declare function map<T>(id: string, over: Ref<unknown[]>, max: number, parallel: number, body: StepDeclaration<T>[]): StepDeclaration<T[]>;
export declare function parallel(id: string, branches: Record<string, StepDeclaration[]>): StepDeclaration<Record<string, unknown>>;
export declare function hole<T>(id: string, inputs: Record<string, Ref<unknown>>, returns: ValueType, groups: string[], checks: string[], maxSteps: number, maxFills: number): StepDeclaration<T>;
export declare function workflow(limits: Limits, body: StepDeclaration[], final: string[]): Program;
export declare function fragment(body: StepDeclaration[]): Fragment;
export interface Fragment { readonly __fragment: unique symbol }
export declare function instance(name: string, value: Fragment): StepDeclaration[];
export declare function localRead(id: string, module: Ref<string>, path: string, bytes: number, lines: number): StepDeclaration<unknown>;
export declare function localGlob(id: string, module: Ref<string>, pattern: string, max: number): StepDeclaration<unknown>;
export declare function localGrep(id: string, module: Ref<string>, pattern: string, max: number): StepDeclaration<unknown>;
export declare function gitStatus(id: string, module: Ref<string>, max: number): StepDeclaration<unknown>;
export declare function gitDiff(id: string, module: Ref<string>, max: number): StepDeclaration<unknown>;
export declare function gitChangedFiles(id: string, module: Ref<string>, max: number): StepDeclaration<unknown>;
export declare function gitLog(id: string, module: Ref<string>, max: number): StepDeclaration<unknown>;
export declare function localCheckResult(id: string, ref: string, equalsExit: number): StepDeclaration<unknown>;
export declare function localSelect(id: string, over: Ref<unknown[]>, field: string, compare: "eq" | "lt" | "le" | "gt" | "ge", value: string | number | boolean): StepDeclaration<unknown>;
export declare function localSort(id: string, over: Ref<unknown[]>, field: string, order: "asc" | "desc"): StepDeclaration<unknown>;
export declare function localUnique(id: string, over: Ref<unknown[]>, field: string): StepDeclaration<unknown>;
export declare function localStats(id: string, over: Ref<unknown[]>, field: string, aggregate: "count" | "sum" | "min" | "max"): StepDeclaration<unknown>;
