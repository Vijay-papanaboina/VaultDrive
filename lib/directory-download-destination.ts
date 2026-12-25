export async function openNewDirectoryFile<T>(
  directory: { getFileHandle(name: string, options?: { create?: boolean }): Promise<{ createWritable(): Promise<T> }> },
  filename: string,
): Promise<T> {
  try {
    await directory.getFileHandle(filename);
    throw new Error(`A file named ${filename} already exists in the download folder.`);
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
  }
  return (await directory.getFileHandle(filename, { create: true })).createWritable();
}
