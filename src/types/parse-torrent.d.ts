declare module 'parse-torrent' {
  const parseTorrent: (input: Buffer) => Promise<unknown>
  export default parseTorrent
}
