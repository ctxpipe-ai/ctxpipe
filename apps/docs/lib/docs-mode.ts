export function isSelfHostingPath(pathname: string) {
  return (
    pathname === "/docs/self-hosting" ||
    pathname.startsWith("/docs/self-hosting/")
  )
}
