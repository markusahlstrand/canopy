/** Addresses that can be sent to somebody. They grant no access and contain no names. */
export const fileLink = (fileId: string, space: string) => '/documents?' + new URLSearchParams({ space, file: fileId });
export const folderLink = (folderId: string, space: string) => '/documents?' + new URLSearchParams({ space, folder: folderId });
