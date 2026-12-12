class Torrentx < Formula
  desc "Find any film or show from your terminal, and actually download it"
  homepage "https://github.com/TheOGHuzzi/TorrentX"
  url "https://registry.npmjs.org/torrentx/-/torrentx-0.4.7.tgz"
  sha256 "66821f7785faa90e85b274b9423c419557906036b236d31cb1a62dc929994e80"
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
