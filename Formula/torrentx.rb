class Torrentx < Formula
  desc "Find any film or show from your terminal, and actually download it"
  homepage "https://github.com/TheOGHuzzi/TorrentX"
  url "https://registry.npmjs.org/torrentx/-/torrentx-0.4.9.tgz"
  sha256 "859958168c35464efbf4110a2e06450a29f91ffbf5a2d1bd667a53a44798e76d"
  license "MIT"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/torrentx --version")
  end
end
