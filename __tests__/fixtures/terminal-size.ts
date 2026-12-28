export function setTerminalSize(size: { columns: number; rows: number }): () => void {
  const columns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
  const rows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
  Object.defineProperty(process.stdout, "columns", {
    value: size.columns,
    configurable: true,
  });
  Object.defineProperty(process.stdout, "rows", { value: size.rows, configurable: true });
  return () => {
    if (columns !== undefined) {
      Object.defineProperty(process.stdout, "columns", columns);
    } else {
      Reflect.deleteProperty(process.stdout, "columns");
    }
    if (rows !== undefined) {
      Object.defineProperty(process.stdout, "rows", rows);
    } else {
      Reflect.deleteProperty(process.stdout, "rows");
    }
  };
}
