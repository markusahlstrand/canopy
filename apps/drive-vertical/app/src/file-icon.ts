import {
  Folder,
  FileText,
  Image as ImageIcon,
  NotebookText,
  FileType,
  FileAudio,
  FileVideo,
  type LucideIcon,
} from "lucide-react";
import { type FileKind } from './items';

export const KIND_ICON: Record<FileKind, LucideIcon> = {
  folder: Folder,
  pdf: FileText,
  image: ImageIcon,
  note: NotebookText,
  doc: FileType,
  audio: FileAudio,
  video: FileVideo,
};
