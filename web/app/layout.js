import "./style.css";
export const metadata = { title: "Satkar AI | Hospitality intelligence for Nepal" };
export default function Layout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
