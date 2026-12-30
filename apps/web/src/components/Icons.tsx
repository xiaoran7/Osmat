import {
  Archive, ArchiveRestore, ArrowDown, ArrowLeft, ArrowUp, Bell, Blocks, ChartNoAxesColumnIncreasing,
  Check, ChevronDown, ChevronRight, CircleQuestionMark, Copy, CornerDownRight, Cpu, Download, Ellipsis, ExternalLink,
  Eye, EyeOff, FileText, Folder, FolderPlus, FolderX, GitBranch, Globe, HardDrive, Hash, History,
  Image, Keyboard, Languages, Layers, ListEnd, LogOut, MemoryStick, Menu, MessageSquareText, Minimize2, Monitor, Moon, Music2,
  Network, OctagonAlert, PanelLeftClose, PanelLeftOpen,
  Paperclip, PencilLine, Pin, Play, Plug, Plus, Printer, Quote, RefreshCw, Search, Send, SendHorizontal,
  ShieldCheck, ShoppingCart, Slash, SlidersHorizontal, Smartphone, Sparkles, Square,
  SquareCheck, SquareCode, Sun, Terminal, Trash2, Volume2, Workflow, X, type LucideIcon, type LucideProps,
} from 'lucide-react';
import { publicAssetUrl } from '../lib/platformGateway';

export type IconProps = LucideProps;

function icon(Glyph: LucideIcon) {
  return function InterfaceIcon({ size = 18, ...props }: IconProps) {
    return <Glyph size={size} strokeWidth={1.85} aria-hidden="true" {...props} />;
  };
}

export const IconAlertFence = icon(OctagonAlert);
export const IconArchive = icon(Archive);
export const IconArrowDown = icon(ArrowDown);
export const IconArrowLeft = icon(ArrowLeft);
export const IconArrowUp = icon(ArrowUp);
export const IconBarChart = icon(ChartNoAxesColumnIncreasing);
export const IconBell = icon(Bell);
export const IconBranch = icon(GitBranch);
export const IconCartFence = icon(ShoppingCart);
export const IconChat = icon(MessageSquareText);
export const IconCheck = icon(Check);
export const IconCheckSquare = icon(SquareCheck);
export const IconChevronDown = icon(ChevronDown);
export const IconChevronRight = icon(ChevronRight);
export const IconClose = icon(X);
export const IconCodeLab = icon(SquareCode);
export const IconCompress = icon(Minimize2);
export const IconCopy = icon(Copy);
export const IconCpu = icon(Cpu);
export const IconDovet = icon(SendHorizontal);
export const IconDownload = icon(Download);
export const IconEdit = icon(PencilLine);
export const IconExternalLink = icon(ExternalLink);
export const IconEye = icon(Eye);
export const IconEyeOff = icon(EyeOff);
export const IconFileText = icon(FileText);
export const IconFolder = icon(Folder);
export const IconFolderOff = icon(FolderX);
export const IconFolderPlus = icon(FolderPlus);
export const IconGlobe = icon(Globe);
export const IconHardDrive = icon(HardDrive);
export const IconHash = icon(Hash);
export const IconHelp = icon(CircleQuestionMark);
export const IconHistory = icon(History);
export const IconImage = icon(Image);
export const IconKeyboard = icon(Keyboard);
export const IconLanguages = icon(Languages);
export const IconLayers = icon(Layers);
export const IconLogOut = icon(LogOut);
export const IconMemory = icon(MemoryStick);
export const IconMenu = icon(Menu);
export const IconMonitor = icon(Monitor);
export const IconMoon = icon(Moon);
export const IconMoreHorizontal = icon(Ellipsis);
export const IconMusic = icon(Music2);
export const IconPaperclip = icon(Paperclip);
export const IconPhone = icon(Smartphone);
export const IconPin = icon(Pin);
export const IconPlay = icon(Play);
export const IconPlug = icon(Plug);
export const IconPlugins = icon(Blocks);
export const IconPlus = icon(Plus);
export const IconPrinter = icon(Printer);
export const IconQuote = icon(Quote);
export const IconQueue = icon(ListEnd);
export const IconSteer = icon(CornerDownRight);
export const IconRefresh = icon(RefreshCw);
export const IconRestore = icon(ArchiveRestore);
export const IconSearch = icon(Search);
export const IconSend = icon(Send);
export const IconShieldKey = icon(ShieldCheck);
export const IconSlash = icon(Slash);
export const IconSliders = icon(SlidersHorizontal);
export const IconSpark = icon(Sparkles);
export const IconStop = icon(Square);
export const IconSun = icon(Sun);
export const IconSwarm = icon(Network);
export const IconTerminal = icon(Terminal);
export const IconTopology = icon(Workflow);
export const IconTrash = icon(Trash2);
export const IconVolume = icon(Volume2);

export function IconSidebarLeft({ direction = 'collapse', size = 18, ...props }: IconProps & { direction?: 'collapse' | 'expand' }) {
  const Glyph = direction === 'expand' ? PanelLeftOpen : PanelLeftClose;
  return <Glyph size={size} strokeWidth={1.85} aria-hidden="true" {...props} />;
}

export function IconMagpie({ size = 18, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 44 44" fill="currentColor" aria-hidden="true" data-icon="magpie" {...props}>
      <use href={`${publicAssetUrl('icons/magpie.svg')}#emblem`} />
    </svg>
  );
}
