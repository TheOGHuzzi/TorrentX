class Torrentx < Formula
  desc "Find any film or show from your terminal, and actually download it"
  homepage "https://github.com/TheOGHuzzi/TorrentX"
  url "https://registry.npmjs.org/torrentx/-/torrentx-0.4.8.tgz"
  sha256 "224a56bf34506b2deae324aef56558ea74d3710edee92954485a42507ff8c708"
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
