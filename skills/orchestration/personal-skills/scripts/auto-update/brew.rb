# Node only. Loaded by update.sh through `brew ruby`; Homebrew still verifies,
# pours and registers the bottle. Never upgrade or relink a dependency here.
require "api/internal"
require "formula_installer"
require "linkage_checker"
require "find"
require "open3"

class NodeUpdate
  PREFIX = HOMEBREW_PREFIX
  NPM = PREFIX/"lib/node_modules/npm"
  DIRS = %w[bin sbin include lib share Frameworks etc].freeze

  def initialize(from, to, backup)
    @from, @to, @backup = from, to, Pathname(backup)
  end

  # We replace these signed steps with a reversible npm tree swap and links.
  def npm_steps
    prefix = "{{HOMEBREW_PREFIX}}"
    modules = "#{prefix}/lib/node_modules"
    npm = "#{modules}/npm"
    manuals = %w[man1 man5 man7]
    dirs = [modules, *manuals.map { |dir| "#{prefix}/share/man/#{dir}" }]
    steps = dirs.map { |path| { "type" => "mkdir_p", "path" => { "path" => path } } }
    steps << { "type" => "remove", "paths" => [{ "path" => npm }], "recursive" => true,
               "guards" => [{ "path" => npm, "condition" => "if_exists", "id" => "1" }] }
    steps << { "type" => "copy", "source" => { "path" => "{{libexec}}/lib/node_modules/npm" },
               "target" => { "path" => modules }, "recursive" => true }
    %w[npm npx].each do |cmd|
      steps << { "type" => "symlink", "source" => { "path" => "#{npm}/bin/#{cmd}-cli.js" },
                 "target" => { "path" => "{{bin}}/#{cmd}" }, "force" => true }
    end
    manuals.each do |dir|
      steps << { "type" => "symlink", "source" => { "path" => "#{npm}/man/#{dir}/{npm,npx,package-}*" },
                 "target" => { "path" => "#{prefix}/share/man/#{dir}" }, "force" => true, "source_glob" => true }
    end
    steps
  end

  def check_plan
    api = Homebrew::API::Internal
    api.fetch_packages_api!(stale_seconds: 0)
    valid, index = Homebrew::API.send(:verify_and_parse_jws, JSON.parse(api.cached_packages_json_file_path.read))
    raise "invalid Homebrew index signature" unless valid
    @node ||= Formula["node"]
    raise "pinned: node" if @node.pinned?
    raise "signed target differs from #{@to}" unless @node.name == "node" && @node.pkg_version.to_s == @to
    raise "not an upgrade" unless PkgVersion.parse(@from) < @node.pkg_version
    @deps = @node.runtime_dependencies(read_from_tab: false, undeclared: false).map(&:to_formula)
    [@node, *@deps].each do |f|
      data = index.fetch("formulae").fetch(f.name)
      raise "unsigned or stale metadata for #{f.name}" unless f.loaded_from_internal_api? && api.formula_hash(f.name) == data
    end
    node = index["formulae"]["node"]
    raise "unsupported Node post-install steps" unless node["post_install_steps"] == npm_steps
    checksum = node.fetch("bottle_checksum")
    raise "no matching signed bottle" unless @node.bottle && @node.bottle.resource.checksum.hexdigest == checksum
    raise "unsupported Node layout" if @node.keg_only? || @node.service? || @node.post_install_defined? || @node.rack.symlink?
    raise "existing destination #{@node.prefix}" if @node.prefix.exist? || @node.prefix.symlink?
    ["node", *@node.aliases].each do |name|
      link = PREFIX/"opt"/name
      next unless link.exist? || link.symlink?
      raise "foreign opt record #{link}" unless link.symlink? && link.realpath.parent == @node.rack
    end
    raise "unsafe opt directory" if (PREFIX/"opt/homebrew").directory? && !(PREFIX/"opt/homebrew").symlink?
    raise "unsafe backup" unless @backup.basename.to_s == "brew.node" && !@backup.symlink?
    raise "unresolved previous switch" if (@backup/"pending").exist?
    raise "unresolved backup" if identity(@backup.parent/"brew.node.pending")
    raise "cannot save npm by rename" unless NPM.directory? && NPM.realpath == NPM && [NPM, @node.rack].all? { |p| p.stat.dev == @backup.parent.stat.dev }
    @deps.each do |f|
      raise "requires dependency change: #{f.name}" unless f.opt_prefix.directory? && f.opt_prefix.realpath == f.prefix
    end
  end

  def health(version)
    keg = @node.rack/version
    raise "wrong Node registration" unless @node.opt_prefix.realpath == keg && @node.linked_keg.realpath == keg
    CacheStoreDatabase.use(:linkage) do |db|
      [@node, *@deps].each do |f|
        path = f == @node ? keg : f.prefix
        unless (path/"INSTALL_RECEIPT.json").file? && f.opt_prefix.realpath == path && (f.keg_only? || f.linked_keg.realpath == path)
          raise "requires dependency change: #{f.name}"
        end
        check = LinkageChecker.new(Keg.new(path), cache_db: db, rebuild_cache: true)
        # The current formula's declared dependencies need not match a retained keg.
        raise "broken linkage #{path}" if check.broken_library_linkage?
      end
    end
    env = { "PATH" => "#{PREFIX}/bin:#{ENV.fetch('PATH')}" }
    %w[node npm npx].each do |cmd|
      bin = PREFIX/"bin"/cmd
      raise "wrong #{cmd} link" if (version == @to || cmd == "node") && bin.readlink.expand_path(bin.dirname) != keg/"bin"/cmd
      output, status = Open3.capture2(env, bin.to_s, "--version")
      expected = cmd == "node" ? "v#{version.split('_').first}" : JSON.parse((NPM/"package.json").read).fetch("version")
      raise "#{cmd} runtime failed" unless status.success? && output.strip == expected
    end
    pi = Pathname(Dir.home)/".local/share/loadout-pi-1.0.0"
    runtime = pi/"runtime.json"
    return unless runtime.file?
    python = JSON.parse(runtime.read).fetch("python")
    raise "credential health failed" unless system(python, (pi/"credential.py").to_s, runtime.to_s, out: File::NULL, err: File::NULL)
  end

  def identity(path)
    stat = File.lstat(path)
    [stat.dev, stat.ino, stat.ctime.to_r]
  rescue Errno::ENOENT
    nil
  end

  # Match the immediate link, not realpath: bin/npm can enter a different keg
  # and then point back out into the shared npm tree. Never follow directory links.
  def links
    result = {}
    (DIRS + %w[opt var/homebrew/linked]).each do |dir|
      root = PREFIX/dir
      next unless root.exist? || root.symlink?
      raise "unsafe link root #{root}" unless root.realpath == root
      Find.find(root.to_s, ignore_error: false) do |path|
        Find.prune if path == NPM.parent.to_s
        next unless File.symlink?(path)
        target = File.readlink(path)
        source = File.expand_path(target, File.dirname(path))
        if source.start_with?("#{@node.rack}/")
          relative = source.delete_prefix("#{@node.rack}/").split("/", 2).last
          next unless dir == "opt" || path == @node.linked_keg.to_s || path == (PREFIX/relative).to_s
        else
          next unless source.start_with?("#{NPM}/man/") && path == (PREFIX/"share"/source.delete_prefix("#{NPM}/")).to_s
        end
        result[path] = [target, identity(path)]
      end
    end
    result
  end

  def switch(installer)
    installer.install
    keg = @node.prefix
    @installed = identity(keg)
    raise "unsupported external files" if %w[var .bottle share/info].any? { |d| (keg/d).exist? }
    # Keg.link can expand another package's directory link or replace a cask
    # link. Reject collisions before asking it to link anything.
    DIRS.each do |dir|
      next unless (keg/dir).directory?
      Find.find((keg/dir).to_s, ignore_error: false) do |path|
        dst = PREFIX/Pathname(path).relative_path_from(keg)
        Find.prune if @before.key?(dst.to_s)
        raise "link conflict #{dst}" if dst.symlink? || (dst.exist? && !(dst.directory? && File.directory?(path)))
      end
    end
    installer.finish
    raise "failed to finish node" if Homebrew.failed?
    raise "lost Node lock" unless FormulaInstaller.locked.include?(@node)
    @before.each do |path, (_, id)|
      next if path.start_with?("#{PREFIX}/opt/")
      raise "changed link #{path}" unless identity(path) == id
      File.unlink(path)
    end
    Keg.new(keg).link
    staged = @backup/"staged-npm"
    FileUtils.cp_r(keg/"libexec/lib/node_modules/npm", staged, preserve: true)
    raise "npm changed" unless identity(NPM) == @old_npm
    NPM.rename(@backup/"npm")
    raise "npm replacement appeared" if identity(NPM)
    staged.rename(NPM)
    @npm = identity(NPM)
    %w[npm npx].each do |cmd|
      link = keg/"bin"/cmd
      link.unlink
      link.make_symlink(NPM/"bin/#{cmd}-cli.js")
    end
    NPM.glob("man/man{1,5,7}/{npm,npx,package-}*").each do |src|
      dst = PREFIX/"share"/src.relative_path_from(NPM)
      raise "unsafe manual directory" unless dst.parent.realpath == dst.parent
      dst.make_symlink(src)
    end
  ensure
    # Freeze the write set before health runs. Do not sweep links found later,
    # or treat an unrelated replacement of a journaled path as ours.
    @after = links
    if @installed
      finished = identity(keg)
      raise "new keg replaced" unless finished&.first(2) == @installed.first(2)
      @installed = finished
    end
  end

  def restore
    # Check the complete journal before making even the first rollback change.
    # A path removed by the switch must still be absent, not a foreign file.
    (@before.keys | @after.keys).each do |path|
      raise "changed link #{path}" unless identity(path) == @after.dig(path, 1)
    end
    raise "new keg changed" unless identity(@node.prefix) == @installed
    raise "npm changed" if (@backup/"npm").directory? && identity(NPM) != @npm
    @after.each do |path, (target, id)|
      next if @before.dig(path, 0) == target
      next if path.start_with?("#{PREFIX}/opt/") && !@before.key?(path) && !@node.aliases.include?(File.basename(path))
      source = File.expand_path(target, File.dirname(path))
      next unless source == @node.prefix.to_s || source.start_with?("#{@node.prefix}/", "#{NPM}/man/")
      raise "changed link #{path}" unless identity(path) == id
      File.unlink(path)
    end
    if (@backup/"npm").directory?
      raise "npm changed" unless identity(NPM) == @npm
      NPM.rename(@backup/"failed-npm") if @npm
      (@backup/"npm").rename(NPM)
    end
    @before.each { |path, (target, _)| File.symlink(target, path) unless @after.dig(path, 0) == target }
    if @installed
      raise "new keg changed" unless identity(@node.prefix) == @installed
      @node.prefix.rename(@backup/"failed-keg")
    end
    raise "link restoration incomplete" unless links.transform_values(&:first) == @before.transform_values(&:first)
    health(@from)
  end

  def run
    check_plan
    installer = FormulaInstaller.new(@node, ignore_deps: true, force_bottle: true, skip_link: true,
                                    skip_post_install: true, installed_on_request: true, quiet: true)
    installer.prelude
    raise "not a bottle" unless installer.pour_bottle?
    installer.fetch
    # finish releases locks owned by its installer. Use an outer owner so that
    # the nested installer reuses those locks through health and rollback.
    guard = FormulaInstaller.new(@node)
    raise "unexpected installer locks" unless FormulaInstaller.locked.empty?
    guard.send(:lock)
    check_plan
    health(@from)
    @before = links
    @old_npm = identity(NPM)
    if @backup.exist?
      known = %w[links.json npm failed-npm failed-keg staged-npm]
      raise "unknown backup contents" unless (@backup.children.map { |p| p.basename.to_s } - known).empty? && (@backup/"links.json").file?
    end
    saved = @backup
    @backup = saved.parent/"brew.node.pending"
    @backup.mkdir
    pending = @backup/"pending"
    pending.write(JSON.generate(@before.transform_values(&:first)))
    begin
      switch(installer)
      health(@to)
      pending.rename(@backup/"links.json")
    rescue Exception => error # include interrupts and Homebrew's SystemExit
      begin
        restore
        FileUtils.rm_r(@backup)
      rescue Exception => failure
        warn "rollback FAILED (#{failure.message}); backup #{@backup}"
        exit 11
      end
      warn "rolled back to #{@from}: #{error.message}"
      exit 10
    end
    FileUtils.rm_r(saved) if saved.exist?
    @backup.rename(saved)
  ensure
    guard&.send(:unlock)
  end
end

if $PROGRAM_NAME == __FILE__
  begin
    NodeUpdate.new(*ARGV).run
  rescue StandardError => error
    abort error.message
  end
end
