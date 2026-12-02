import ts from "typescript";

/** Read the same configured project as tsc using the consumer's TypeScript 6 editor API. */
export function firstLevelDiagnostics(
  project: string,
  config: string,
  file: string,
): readonly string[] {
  const parsed = ts.getParsedCommandLineOfConfigFile(config, undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(
        ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
      );
    },
  });
  if (!parsed || parsed.errors.length > 0)
    throw new Error(`Cannot load project: ${config}`);

  const service = ts.createLanguageService({
    ...ts.sys,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getCurrentDirectory: () => project,
    getCompilationSettings: () => parsed.options,
    getScriptFileNames: () => parsed.fileNames,
    getScriptVersion: () => "0",
    getScriptSnapshot(path) {
      const source = ts.sys.readFile(path);
      return source === undefined
        ? undefined
        : ts.ScriptSnapshot.fromString(source);
    },
    getDefaultLibFileName: ts.getDefaultLibFilePath,
  });
  try {
    return service
      .getSemanticDiagnostics(file)
      .map(({ messageText }) =>
        typeof messageText === "string"
          ? messageText
          : [
              messageText.messageText,
              ...(messageText.next ?? []).map((child) => child.messageText),
            ].join("\n"),
      );
  } finally {
    service.dispose();
  }
}
