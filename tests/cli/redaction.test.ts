import { describe, expect, it } from "vitest";
import { withoutPasswords } from "../../src/redaction.js";

describe("agbossjs/agboss#891: withoutPasswords — no password of a connection string is printed", () => {
  it.each([
    ["mysql://u:secret@h/db", "mysql://u:***@h/db"],
    ["mysql://u:p@ss@h/db", "mysql://u:***@h/db"],
    ["mysql://u:p/ss@h/db", "mysql://u:***@h/db"],
    ["mysql://u:12/ss@h/db", "mysql://u:***@h/db"],
    ["mysql://u:p:ss@h/db", "mysql://u:***@h/db"],
    ["mysql://u:p%40ss@h:5432/db", "mysql://u:***@h:5432/db"],
    ["mysql://u:p#ss@h/db", "mysql://u:***@h/db"],
    ["mysql://u:p?ss@h/db", "mysql://u:***@h/db"],
    [
      "mongodb+srv://u:secret@cluster.example.net/?w=majority",
      "mongodb+srv://u:***@cluster.example.net/?w=majority",
    ],
    [
      "mongodb://u:p@ss@h1:27017,h2:27017/db?replicaSet=rs0",
      "mongodb://u:***@h1:27017,h2:27017/db?replicaSet=rs0",
    ],
    ["mysql://h/db?user=u&password=secret&x=1", "mysql://h/db?user=u&password=***&x=1"],
    ["mysql://h/db?sslpassword=secret", "mysql://h/db?sslpassword=***"],
    ["mongodb://h/db?pass=secret", "mongodb://h/db?pass=***"],
    ["mysql://h/db?password=ab#cd", "mysql://h/db?password=***"],
    ["mysql://h/db?sslpassword=ab#cd&x=1", "mysql://h/db?sslpassword=***&x=1"],
    ["mongodb://h/db?w=1&pass=ab;cd#ef", "mongodb://h/db?w=1&pass=***"],
    [
      "failed: connect mysql://u:secret@h/db (refused)",
      "failed: connect mysql://u:***@h/db (refused)",
    ],
    [
      "from mongodb://a:secret@h1/x to mysql://b:p@ss@h2/y",
      "from mongodb://a:***@h1/x to mysql://b:***@h2/y",
    ],
  ])("%s", (text, masked) => {
    expect(withoutPasswords(text)).toBe(masked);
    expect(withoutPasswords(text)).not.toMatch(
      /secret|p@ss|p\/ss|12\/ss|p:ss|p%40ss|p#ss|p\?ss|cd/u,
    );
  });

  it("a text with no connection string is kept as it is", () => {
    expect(withoutPasswords("schema t_1 is at migration 29")).toBe("schema t_1 is at migration 29");
    expect(withoutPasswords("mail me at u@h, ok")).toBe("mail me at u@h, ok");
    expect(withoutPasswords("mongodb://h1,h2/db?replicaSet=rs0")).toBe(
      "mongodb://h1,h2/db?replicaSet=rs0",
    );
  });

  it("a password of any printable characters never comes out (500 seeded draws)", () => {
    const printable = Array.from({ length: 94 }, (_, at) => String.fromCharCode(33 + at)).join("");
    let seed = 891;
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    const leaks: string[] = [];
    for (let draw = 0; draw < 500; draw += 1) {
      const length = 8 + (next() % 16);
      const password = Array.from({ length }, () => printable[next() % printable.length]).join("");
      const text = `failed on mongodb://app:${password}@h1:27017,h2:27017/agboss?replicaSet=rs0 now`;
      // a query parameter's password ends at the next "&" (that is how a URL is read)
      const value = password.replaceAll("&", "");
      const query = `failed on mongodb://h1,h2/agboss?replicaSet=rs0&password=${value} now`;
      if (withoutPasswords(text).includes(password)) leaks.push(password);
      if (value.length >= 8 && withoutPasswords(query).includes(value)) leaks.push(value);
    }

    expect(leaks).toEqual([]);
  });
});

describe("withoutPasswords: what is no password", () => {
  it.each([
    ["see user:pw@host", "a token with no scheme is no connection string"],
    ["mysql://u@h/db", "a userinfo with no password"],
    ["mysql://h:3306/db", "a port, with no userinfo"],
    ["u@mysql://h:3306/db", "an @ before the scheme"],
  ])("%s is kept as it is (%s)", (text) => {
    expect(withoutPasswords(text)).toBe(text);
  });

  it("the whitespace between tokens is kept as it was, runs and tabs and line ends included", () => {
    expect(withoutPasswords("a  mysql://u:secret@h\t\tb\n\nc")).toBe(
      "a  mysql://u:***@h\t\tb\n\nc",
    );
  });
});
