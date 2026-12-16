export interface FileSystemPermissionDescriptor {
  mode?: "read" | "readwrite";
}

export interface FileSystemDirectoryPickerOptions {
  id?: string;
  mode?: "read" | "readwrite";
  startIn?: "desktop" | "documents" | "downloads" | "music" | "pictures" | "videos" | FileSystemHandle;
}

declare global {
  interface FileSystemHandle {
    queryPermission?(descriptor?: FileSystemPermissionDescriptor): Promise<PermissionState>;
    requestPermission?(descriptor?: FileSystemPermissionDescriptor): Promise<PermissionState>;
  }

  interface FileSystemDirectoryHandle {
    entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
    values(): AsyncIterableIterator<FileSystemHandle>;
    keys(): AsyncIterableIterator<string>;
  }

  interface Window {
    showDirectoryPicker?(
      options?: FileSystemDirectoryPickerOptions
    ): Promise<FileSystemDirectoryHandle>;
  }
}

export {};
